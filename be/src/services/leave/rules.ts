/**
 * Instructor leave — the rules, as pure functions.
 *
 * Kept decidable without a database, an env or a clock (see rules.test.ts) — the
 * one import is `lib/studio-time`, which is the same kind of thing: pure arithmetic.
 * `requests.ts` is the only thing that queries; the queries NARROW candidates
 * and these functions decide.
 *
 * Two things to keep in mind while reading:
 *
 *  - **The Pool is a stored grant; everything drawn from it is derived.** The
 *    Pool for one instructor, Leave Type and Leave Year is a row (carry-over
 *    forces that — see docs/adr/0001). Taken and Committed are still summed from
 *    the requests themselves, so Remaining = Pool − Committed and withdrawing,
 *    cancelling, rejecting or revoking returns the days with no code at all: the
 *    row simply leaves the counted set. Nothing is ever written back when a
 *    request changes status, and a column holding Taken or Remaining would give
 *    that property up.
 *  - **Dates here are plain dates**, `YYYY-MM-DD`, read as calendar days on the
 *    studio's clock (its `tenants.timezone`, passed in wherever a zone
 *    matters). They are not instants. The only place an instant appears is
 *    `leaveWindow`, which turns a run of days into the [start, end) window the
 *    occupancy module compares against.
 */

import { dayWindow, daysBetween, instantAt, localDate, type PlainDate } from '../../lib/studio-time'
import { tenantKey } from '../../lib/object-key'

/** Studio-clock arithmetic lives in `lib/studio-time`; the plain-date type is
 *  re-exported so the leave rules still read as one vocabulary. */
export type { PlainDate }

export type LeaveType = 'annual' | 'medical' | 'study'
export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'cancelled' | 'revoked'
/** Which half of the day, if it is a half day at all. */
export type LeaveHalfDay = 'none' | 'morning' | 'afternoon'

/** Morning ends and afternoon begins at 13:00 on the studio's clock. */
export const HALF_DAY_BOUNDARY_HOUR = 13

/**
 * Days a request consumes: one per calendar date, INCLUSIVE of both ends. There
 * is no working-pattern or public-holiday data in this system, so a Sunday
 * inside a range still costs a day — an instructor who wants to skip it files
 * two requests.
 *
 * A half day costs 0.5, and is only ever a single date — `checkLeaveSubmission`
 * refuses the marker on a range before it can be counted.
 */
export function countLeaveDays(
  startDate: PlainDate,
  endDate: PlainDate,
  halfDay: LeaveHalfDay = 'none',
): number {
  const days = daysBetween(startDate, endDate) + 1
  return halfDay === 'none' || days !== 1 ? days : 0.5
}

/** The leave year a request counts against: the year it starts in. A range that
 *  crosses new year counts wholly against the year it began. */
export function leaveYearOf(startDate: PlainDate): number {
  return Number(startDate.slice(0, 4))
}

/**
 * The run of days as a half-open instant window on the studio's clock — start
 * of the first day up to start of the day AFTER the last. This is what gets
 * handed to the occupancy module, so it must not bleed into the adjacent day.
 * A day on which daylight saving changes is 23 or 25 hours long.
 *
 * A half day trims that window at 13:00 on the wall clock: morning is [day
 * start, 13:00), afternoon is [13:00, day end). Because the window is half-open
 * and the overlap rule ignores touching endpoints, a 12:00–13:00 event is
 * morning only, a 13:00–14:00 event is afternoon only, and anything crossing
 * 13:00 overlaps BOTH halves — which is exactly the intended rule.
 *
 * A half-day marker is only valid on a single date; a range keeps its first
 * day's boundary, which is moot because `checkLeaveSubmission` refuses it.
 */
export function leaveWindow(
  timezone: string,
  startDate: PlainDate,
  endDate: PlainDate,
  halfDay: LeaveHalfDay = 'none',
): { startsAt: Date; endsAt: Date } {
  const { startsAt, endsAt } = dayWindow(timezone, startDate, endDate)
  const boundary = instantAt(timezone, startDate, `${HALF_DAY_BOUNDARY_HOUR}:00`)
  return {
    startsAt: halfDay === 'afternoon' ? boundary : startsAt,
    endsAt: halfDay === 'morning' ? boundary : endsAt,
  }
}

/**
 * A window trimmed to the part of it a view actually covers. The leave calendar
 * measures its over-cap peak on this: inside the view every overlapping absence
 * has been fetched and the peak is exact, while outside it the rows are only
 * whatever else happened to reach in, so a peak taken there is off a partial
 * count. Callers pass windows that already overlap, so the result is never
 * inverted.
 */
export function clipWindow(
  window: { startsAt: Date; endsAt: Date },
  view: { startsAt: Date; endsAt: Date },
): { startsAt: Date; endsAt: Date } {
  return {
    startsAt: new Date(Math.max(window.startsAt.getTime(), view.startsAt.getTime())),
    endsAt: new Date(Math.min(window.endsAt.getTime(), view.endsAt.getTime())),
  }
}

/**
 * Does leave of this shape take the instructor off a class that STARTS at this
 * wall-clock time? `startTime` is `HH:MM` on the leave date read on the studio's
 * clock — exactly what the scheduling forms hold in their time input.
 *
 * This is the instructor PICKER's question, not the server's. Two consequences,
 * both deliberate, both in the direction of "let it through and let the save
 * decide":
 *
 *  - **No time known, no refusal.** A screen that has only a date passes
 *    nothing, and a half day comes back `false`: the instructor is labelled with
 *    the half and stays selectable.
 *  - **Only the start is read.** A class straddling the boundary counts as the
 *    half it begins in, where `leaveWindow` overlaps BOTH halves and the server
 *    refuses it. So the picker can be laxer than the save — never stricter,
 *    which would hide a slot the server would have taken.
 */
export function leaveCoversStart(halfDay: LeaveHalfDay, startTime?: string): boolean {
  if (halfDay === 'none') return true
  // The boundary is a whole hour, so the hour alone decides it.
  const hour = Number(/^(\d{1,2}):/.exec(startTime ?? '')?.[1])
  if (!Number.isInteger(hour)) return false
  return halfDay === (hour < HALF_DAY_BOUNDARY_HOUR ? 'morning' : 'afternoon')
}

// ── The Pool, and what is drawn from it ────────────────────────────────────

/** What a row contributes to a sum. Nothing else about it matters here. */
export interface LeaveDaysRow {
  type: LeaveType
  leaveYear: number
  status: LeaveStatus
  days: number
}

/**
 * Leave that takes an instructor off the schedule (see schedule/occupancy.ts).
 * Pending counts as well as approved, so a request cannot become impossible to
 * approve because someone was scheduled in the gap before the decision.
 *
 * Deliberately not COMMITTED_STATUSES: that one is about the Pool, this one is
 * about a calendar, and they are free to diverge.
 */
export const OCCUPYING_STATUSES: readonly LeaveStatus[] = ['approved', 'pending']

/** What has actually been taken — the number an instructor sees as "used". */
export const TAKEN_STATUSES: readonly LeaveStatus[] = ['approved']
/** What a NEW submission is measured against. Pending counts too: that is what
 *  stops two simultaneous requests from together exceeding the Pool. */
export const COMMITTED_STATUSES: readonly LeaveStatus[] = ['approved', 'pending']

/** Which rows a sum counts: one Leave Type, one Leave Year, one set of statuses.
 *  The Leave Types and the two status sets are what keep Taken, Committed and
 *  each type's Pool from ever being the same number. */
interface LeaveDaysScope {
  type: LeaveType
  leaveYear: number
  statuses: readonly LeaveStatus[]
}

/** Days are 0.5-grained; sum in halves so 0.5 + 0.5 + 0.5 is exactly 1.5. */
export function sumLeaveDays(rows: readonly LeaveDaysRow[], scope: LeaveDaysScope): number {
  let halves = 0
  for (const r of rows) {
    if (r.type !== scope.type) continue
    if (r.leaveYear !== scope.leaveYear) continue
    if (!scope.statuses.includes(r.status)) continue
    halves += Math.round(r.days * 2)
  }
  return halves / 2
}

/**
 * **Carried Days** into a Leave Year: what is left of the previous one, capped
 * by the studio-wide `cap` from Global Policy.
 *
 * Two rules live here rather than at the call sites, so that neither can be
 * forgotten by a future one:
 *
 *  - **Only annual carries.** Banking sick days year on year is not something
 *    the studio wants to owe, and study leave is use-it-or-lose-it for the same
 *    reason. Making it a branch of this function means no caller has to know
 *    that — a third Leave Type cost nothing here.
 *  - **A negative previous Remaining carries 0, not a debt.** A Pool lowered
 *    below what was already Committed shows an honest negative for that year
 *    (`leavePoolFigures` does not clamp), but the year boundary wipes it: the
 *    instructor starts January whole.
 *
 * Halves pass through exactly — `min`/`max` return one of their operands, so
 * 3.5 carried is 3.5. Where the previous year has no stored Pool at all the
 * caller passes nothing here and carries 0; this function never looks further
 * back than the one figure it is given, which is what makes the chain finite.
 */
export function carriedDays(type: LeaveType, previousRemaining: number, cap: number): number {
  if (type !== 'annual') return 0
  return Math.min(cap, Math.max(0, previousRemaining))
}

/**
 * What a Leave Year that is already open gains in **Carried Days** when the year
 * before it gets `returned` days back: a request still pending over 1 January,
 * then rejected or withdrawn. The Pool was frozen with that request Committed.
 *
 * The difference between two carries, so the cap and a year in the negative
 * hold: someone already carrying the cap gains nothing.
 */
export function carriedBack(type: LeaveType, remainingNow: number, returned: number, cap: number): number {
  return carriedDays(type, remainingNow, cap) - carriedDays(type, remainingNow - returned, cap)
}

/**
 * A Leave Year's **Pool**: Assigned Days plus Carried Days.
 *
 * Trivial on purpose. It exists so that the materialisation wrapper in
 * `requests.ts` — the one piece of this feature no test can reach, because
 * there is no test database — performs no arithmetic of its own, and so that
 * carry-over has exactly one place to arrive (`carriedDays`, above).
 *
 * Both figures are 0.5-grained, and halves are exact in binary floating point,
 * so a half carried in comes out a half.
 */
export function poolDays(assigned: number, carried: number): number {
  return assigned + carried
}

/** What one Pool and one set of request rows work out to — the COMPUTATION's
 *  result, camelCase and internal. The snake_case API shapes built from it are
 *  `LeaveBalance` and `LeaveFiguresResponse` in `requests.ts`; keeping them
 *  apart is what lets a response field be renamed without touching a rule. */
interface LeavePoolFigures {
  type: LeaveType
  pool: number
  /** Approved days only. */
  taken: number
  /** Awaiting a decision. Committed is `taken + pending`. */
  pending: number
  /** Pool − Committed. */
  remaining: number
}

/**
 * Every number for one instructor, one Leave Type, one Leave Year, from their
 * Pool and their request rows. All the arithmetic of a Pool read lives here;
 * `requests.ts` only fetches the rows and the Pool.
 *
 * Remaining subtracts **Committed** — pending as well as approved — so the
 * figure an instructor is shown is the one `checkLeaveSubmission` measures a new
 * request against. Taken stays approved-only alongside it, and the two are
 * different numbers whenever anything is awaiting a decision.
 *
 * Not clamped: a Pool lowered below what is already Committed shows an honest
 * negative, because hiding it would be a lie about where the instructor stands.
 */
export function leavePoolFigures(
  type: LeaveType,
  pool: number,
  rows: readonly LeaveDaysRow[],
  leaveYear: number,
): LeavePoolFigures {
  const scope = { type, leaveYear }
  const taken = sumLeaveDays(rows, { ...scope, statuses: TAKEN_STATUSES })
  const committed = sumLeaveDays(rows, { ...scope, statuses: COMMITTED_STATUSES })
  return { type, pool, taken, pending: committed - taken, remaining: pool - committed }
}

// ── The admin's adjustment ─────────────────────────────────────────────────

/**
 * The Pool that yields `desiredRemaining` — the inverse of the `pool − committed`
 * in `leavePoolFigures`, which is what makes the round trip exact: an admin types
 * the Remaining, and that is the number the instructor then sees.
 *
 * `committedDays` is **Committed** — pending as well as approved — because that
 * is what Remaining subtracts. Summed in halves for the same reason
 * `sumLeaveDays` is: 3.5 days taken and 9 wanted is a Pool of 12.5 exactly.
 *
 * Only the CURRENT Leave Year is adjustable: a future year has no stored Pool to
 * move and a past one is frozen history. That is the caller's business — this is
 * arithmetic.
 */
export function poolForRemaining(desiredRemaining: number, committedDays: number): number {
  return (Math.round(desiredRemaining * 2) + Math.round(committedDays * 2)) / 2
}

type RemainingAdjustmentCode = 'remaining_above_pool' | 'remaining_below_zero'

/**
 * What an admin may set a Remaining to: anywhere from 0 up to `ceiling`, both
 * ends included.
 *
 * The ceiling is **Assigned Days plus Carried Days** — what the year was worth
 * before anyone touched it — and deliberately NOT the stored Pool. An adjustment back-solves the
 * Pool from the Remaining that was typed, so bounding against the stored Pool
 * would make every adjustment a one-way ratchet: a figure typed too low would
 * lower the Pool, and restoring the original number would then be refused as a
 * grant. Bounded against Assigned + Carried, a typo is correctable and giving
 * MORE than was agreed still needs Assigned Days raised first.
 *
 * Both refusals name the number they are measured against; that message is what
 * the admin is shown.
 */
export function checkRemainingAdjustment(
  type: LeaveType,
  desiredRemaining: number,
  ceiling: number,
): { ok: true } | { ok: false; code: RemainingAdjustmentCode; message: string } {
  if (desiredRemaining < 0) {
    return {
      ok: false,
      code: 'remaining_below_zero',
      message: `Remaining ${type} days cannot be negative. The lowest you can set is 0.`,
    }
  }
  if (desiredRemaining > ceiling) {
    return {
      ok: false,
      code: 'remaining_above_pool',
      message:
        `That is more than their ${ceiling} ${type} ${plural(ceiling)} for this year — ` +
        `their Assigned Days plus what they carried in — which is the most you can set. ` +
        `Raising their Assigned Days raises that ceiling.`,
    }
  }
  return { ok: true }
}

// ── Submission ─────────────────────────────────────────────────────────────

/** How far back a medical request may reach. It is the only type that may reach
 *  back at all — annual and study must both start after today. */
export const MEDICAL_BACKDATE_DAYS = 7

type LeaveRefusalCode =
  | 'invalid_date_range'
  | 'half_day_requires_single_date'
  | 'leave_must_start_in_future'
  | 'medical_leave_backdated_too_far'
  | 'insufficient_leave_balance'

interface LeaveSubmission {
  type: LeaveType
  startDate: PlainDate
  endDate: PlainDate
  /** Single-date requests only; a range must be full days. */
  halfDay?: LeaveHalfDay
  /** Today on the studio's clock. */
  today: PlainDate
  /** This instructor's **Pool** for this Leave Type and Leave Year — per person,
   *  not a studio-wide figure, and the number this request is drawn from. */
  pool: number
  /** This instructor's approved + pending days for this type and leave year. */
  committedDays: number
}

type LeaveCheck =
  | { ok: true; days: number; leaveYear: number }
  | { ok: false; code: LeaveRefusalCode; message: string }

const plural = (n: number) => (n === 1 ? 'day' : 'days')
/** A Leave Type at the start of a sentence. */
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * Everything about a submission that can be decided without touching the
 * database: the range makes sense, the dates are filable, and the days fit in
 * what is left. The remaining rule — no clash with a future assignment — needs
 * the schedule and lives in `requests.ts`.
 */
export function checkLeaveSubmission(input: LeaveSubmission): LeaveCheck {
  const halfDay = input.halfDay ?? 'none'
  const dates = countLeaveDays(input.startDate, input.endDate)
  if (dates < 1) {
    return { ok: false, code: 'invalid_date_range', message: 'End date must be on or after the start date.' }
  }
  if (halfDay !== 'none' && dates !== 1) {
    return {
      ok: false,
      code: 'half_day_requires_single_date',
      message:
        'A half day has to be a single date. Use the same first and last day, ' +
        'or request full days and file the half day separately.',
    }
  }
  const days = countLeaveDays(input.startDate, input.endDate, halfDay)

  const startOffset = daysBetween(input.today, input.startDate)
  // Everything that is not medical must start after today: only an illness is
  // filed after the fact. There is deliberately no minimum notice on top of
  // this — an admin who thinks a request came too late rejects it, with a
  // reason, which is a rule the pending queue already enforces.
  if (input.type !== 'medical' && startOffset < 1) {
    return {
      ok: false,
      code: 'leave_must_start_in_future',
      message: `${titleCase(input.type)} leave must start after today. Pick a later start date.`,
    }
  }
  if (input.type === 'medical' && startOffset < -MEDICAL_BACKDATE_DAYS) {
    return {
      ok: false,
      code: 'medical_leave_backdated_too_far',
      message: `Medical leave can be backdated by at most ${MEDICAL_BACKDATE_DAYS} days.`,
    }
  }

  const remaining = input.pool - input.committedDays
  if (days > remaining) {
    // The year the request counts against, which in December is often the next one.
    const year = leaveYearOf(input.startDate)
    const when = year === leaveYearOf(input.today) ? 'this year' : `for ${year}`
    return {
      ok: false,
      code: 'insufficient_leave_balance',
      message:
        `That request is ${days} ${plural(days)}. Your ${input.type} Pool ${when} is ` +
        `${input.pool} ${plural(input.pool)}, with ${remaining} remaining — approved and ` +
        `pending requests both count.`,
    }
  }

  return { ok: true, days, leaveYear: leaveYearOf(input.startDate) }
}

/**
 * Only a conflict that ENDS in the future blocks a submission. That is what
 * makes backdated medical leave filable: it records the absence without being
 * obstructed by — or disturbing — classes that already happened.
 */
export function futureConflicts<T extends { ends_at: string }>(
  conflicts: readonly T[],
  now: Date,
): T[] {
  return conflicts.filter(c => Date.parse(c.ends_at) > now.getTime())
}

// ── Leave Caps ─────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "18 Aug 2026". A plain date read as itself — never parsed as an instant, so
 *  nothing shifts a day either way. */
export function formatLeaveDate(d: PlainDate): string {
  return `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`
}

interface LeaveInstantWindow {
  startsAt: Date
  endsAt: Date
}

/** One colleague's occupying leave, as a **Leave Cap** or a **Leave Conflict**
 *  counts it: an instant window (from `leaveWindow`, so half days are already
 *  exact), plus the two facts that decide which rule counts it. */
export interface LeaveCapPeer extends LeaveInstantWindow {
  instructorId: string
  instructorName: string
  type: LeaveType
}

/**
 * The **peak**: the greatest number of peers away at any single instant inside
 * `window`, and who they are.
 *
 * A headcount of overlapping people is the wrong number and refuses leave that
 * is fine — cap 2, Alice away Monday, Cara away Wednesday, Bob asking for
 * Monday–Wednesday: two people overlap Bob, but at no instant are more than two
 * away. The count can only RISE at a window's start, so the boundary instants
 * (the requested window's own start, plus every peer start inside it) are the
 * only ones worth sampling. Windows are half-open, so a morning and an afternoon
 * on the same date never share an instant.
 */
export function peakLeaveAway(
  window: LeaveInstantWindow,
  peers: readonly LeaveCapPeer[],
): { at: Date; away: LeaveCapPeer[] } {
  const instants = [
    window.startsAt,
    ...peers.map(p => p.startsAt).filter(t => t > window.startsAt && t < window.endsAt),
  ]
  let best = { at: window.startsAt, away: [] as LeaveCapPeer[] }
  for (const at of instants) {
    const away = peers.filter(p => p.startsAt <= at && p.endsAt > at)
    if (away.length > best.away.length) best = { at, away }
  }
  return best
}

/** "Alice", "Alice and Cara", "Alice, Bob and Cara". */
const nameList = new Intl.ListFormat('en', { type: 'conjunction' })

interface LeaveCapInput {
  type: LeaveType
  /** The instructors the APPLICANT is in a declared **Leave Conflict** with —
   *  nobody else's declarations decide this, and an archived partner is not in
   *  the set, so their conflicts refuse nothing. */
  conflictPartnerIds: readonly string[]
  /** The requested window, from `leaveWindow`. */
  window: LeaveInstantWindow
  /** The studio's zone: the date a refusal or a warning names is read on its clock. */
  timezone: string
  /** Every OTHER instructor's occupying leave overlapping the window. Which of
   *  them each rule counts is decided here, not by the query. */
  peers: readonly LeaveCapPeer[]
  studyCap: number
}

/**
 * The **Leave Conflict** rule and the **Leave Cap**, in one place so the
 * asymmetry between them cannot drift.
 *
 *  - **Medical is never refused**, whoever files it. It still sits in `peers`
 *    for everybody else, because the studio has lost that instructor whatever
 *    the reason.
 *  - A **Leave Conflict counts every Leave Type**, and only the applicant's own
 *    declared partners: two people the admin named cannot both be away.
 *  - The **Study Leave cap counts study leave only**, over every instructor —
 *    counting all leave would make study leave nearly unobtainable.
 *  - A study request from someone with declared partners must clear BOTH.
 *
 * The two refusals say different things, and the difference is forced:
 *
 *  - A **conflict refusal names the partner**. The admin declared that pair and
 *    the applicant is in it, so nothing the applicant did not already know is
 *    disclosed.
 *  - A **study-cap refusal names nobody**. Naming the colleagues would say they
 *    are on study leave — the one detail the leave calendar redacts from an
 *    instructor — because the study cap is now the only headcount rule left, so
 *    a shared wording would give the Leave Type away by elimination.
 */
export function checkLeaveCaps(
  input: LeaveCapInput,
): { ok: true } | { ok: false; code: 'leave_conflict' | 'leave_cap_reached'; message: string } {
  if (input.type === 'medical') return { ok: true }
  const over = leaveCapExceedance(input)
  if (!over) return { ok: true }
  const on = formatLeaveDate(localDate(input.timezone, over.at))
  if (over.rule === 'study_cap') {
    return {
      ok: false,
      code: 'leave_cap_reached',
      message: `The most instructors who can be on study leave at once is already reached on ${on}.`,
    }
  }
  const names = nameList.format(over.away.map(p => p.instructorName))
  return {
    ok: false,
    code: 'leave_conflict',
    message:
      `${names} ${over.away.length === 1 ? 'is' : 'are'} already on leave on ${on}. ` +
      `You and ${names} cannot be away at the same time.`,
  }
}

/** The moment a rule is exceeded, who else is away then, the cap it is over, and
 *  WHICH rule produced it — the last of those is what decides how much the
 *  refusal, the warning and the calendar flag may say. */
interface LeaveCapExceedance {
  at: Date
  away: LeaveCapPeer[]
  cap: number
  rule: 'conflict' | 'study_cap'
}

/**
 * Whether this leave puts the studio over a **Leave Cap**, counting the
 * applicant — the measurement `checkLeaveCaps` refuses on, without the refusal.
 *
 * Medical is NOT exempt here, and that is the whole point: it is never refused,
 * so an over-cap medical absence is a fact the studio has to be told rather than
 * a request to turn down (§17). Everything else that exceeds a cap was refused
 * at submission and never reaches this, except where an admin lowered a cap
 * afterwards — never retroactive — which is equally worth reporting.
 */
export function leaveCapExceedance(input: LeaveCapInput): LeaveCapExceedance | null {
  const counted: { peers: LeaveCapPeer[]; cap: number; rule: LeaveCapExceedance['rule'] }[] = []
  if (input.conflictPartnerIds.length > 0) {
    // A declared pair is just a counted set with a cap of 1: the applicant plus
    // any one partner is already two, which is one too many.
    counted.push({
      peers: input.peers.filter(p => input.conflictPartnerIds.includes(p.instructorId)),
      cap: 1,
      rule: 'conflict',
    })
  }
  if (input.type === 'study') {
    counted.push({
      peers: input.peers.filter(p => p.type === 'study'),
      cap: input.studyCap,
      rule: 'study_cap',
    })
  }

  for (const { peers, cap, rule } of counted) {
    const { at, away } = peakLeaveAway(input.window, peers)
    // The applicant counts themselves.
    if (away.length + 1 > cap) return { at, away, cap, rule }
  }
  return null
}

/**
 * The sentence the admins' submission email carries — empty unless a rule is
 * exceeded, because the renderer has no conditionals and an empty variable is
 * how a template says nothing.
 *
 * This is what a breached **Leave Conflict** looks like in practice: medical
 * leave is never refused, so the pair the admin declared can still end up away
 * together, and the admins have to be told in time to arrange cover.
 *
 * The redaction that shapes the refusal does not apply here — an admin sees
 * every colleague's Leave Type on the calendar already — so the conflict
 * warning names the partner and the study warning names the leave type. Both
 * come from the same measurement (`leaveCapExceedance`) as the refusal and the
 * calendar's flag, so the three reports can never disagree.
 *
 * The study headcount is always at least 2 (it is over a cap of at least 1), so
 * its plural needs no branch.
 */
export function leaveCapWarning(input: LeaveCapInput): string {
  const over = leaveCapExceedance(input)
  if (!over) return ''
  const on = formatLeaveDate(localDate(input.timezone, over.at))
  if (over.rule === 'study_cap') {
    return `⚠️ This puts ${over.away.length + 1} instructors on study leave on ${on}, above the cap of ${over.cap}.`
  }
  const names = nameList.format(over.away.map(p => p.instructorName))
  return (
    `⚠️ This breaches a declared leave conflict: ${names} ${over.away.length === 1 ? 'is' : 'are'} ` +
    `also away on ${on}. Cover has to be arranged.`
  )
}

// ── Supporting Document ────────────────────────────────────────────────────

/** 5MB. Refused before a single byte reaches storage. */
export const SUPPORTING_DOCUMENT_MAX_BYTES = 5 * 1024 * 1024

/** The only three things a Supporting Document may be, and the extension each is
 *  kept as. */
const SUPPORTING_DOCUMENT_TYPES: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'application/pdf': 'pdf',
}

type SupportingDocumentRefusalCode =
  | 'document_not_allowed_on_annual_leave'
  | 'document_type_not_allowed'
  | 'document_empty'
  | 'document_too_large'

type SupportingDocumentCheck =
  | { ok: true; extension: string }
  | { ok: false; code: SupportingDocumentRefusalCode; message: string }

/**
 * Whether this upload may be attached at all — the whole of the file rule, and
 * therefore the whole of what the route has to trust. The browser's `accept`
 * attribute is a convenience; this is the check.
 *
 * A **medical or a study** request takes one — both have something to evidence,
 * a certificate on one and a course confirmation on the other. Annual leave has
 * nothing to show, so the document is refused there and only there. It is always
 * OPTIONAL: the key derives from the request id, so the file can only arrive
 * after the row exists.
 *
 * The content type is what the client declared, which is why the object is put
 * in a bucket nothing can read without a signed URL: a mislabelled file is then
 * only ever shown back to the two people already allowed to see it.
 */
export function checkSupportingDocument(input: {
  leaveType: LeaveType
  contentType: string
  size: number
}): SupportingDocumentCheck {
  if (input.leaveType === 'annual') {
    return {
      ok: false,
      code: 'document_not_allowed_on_annual_leave',
      message: 'Only a medical or study leave request takes a Supporting Document.',
    }
  }
  // `image/png; charset=binary` is still image/png.
  const extension =
    SUPPORTING_DOCUMENT_TYPES[(input.contentType.split(';')[0] ?? '').trim().toLowerCase()]
  if (!extension) {
    return {
      ok: false,
      code: 'document_type_not_allowed',
      message: 'A Supporting Document has to be a JPG, PNG or PDF.',
    }
  }
  if (input.size < 1) {
    return { ok: false, code: 'document_empty', message: 'That file is empty.' }
  }
  if (input.size > SUPPORTING_DOCUMENT_MAX_BYTES) {
    return {
      ok: false,
      code: 'document_too_large',
      message: `A Supporting Document can be at most ${SUPPORTING_DOCUMENT_MAX_BYTES / (1024 * 1024)}MB.`,
    }
  }
  return { ok: true, extension }
}

const STATUSES_TAKING_A_DOCUMENT = ['pending', 'approved'] as const satisfies readonly LeaveStatus[]

export function checkRequestTakesDocument(
  status: LeaveStatus,
): { ok: true } | { ok: false; code: 'document_request_closed'; message: string } {
  if ((STATUSES_TAKING_A_DOCUMENT as readonly LeaveStatus[]).includes(status)) return { ok: true }
  return {
    ok: false,
    code: 'document_request_closed',
    message: `This request was ${status}. A Supporting Document can only be attached to a pending or approved request.`,
  }
}

/** Where one upload's object lives. Each upload has a key of its own, so an
 *  upload a decision overtakes never writes over the file its request already
 *  holds; the upload service deletes whichever file the row stops pointing at.
 *
 *  Under the owning studio's prefix: a Supporting Document is a health
 *  document on a public-read bucket, so the key is the only thing standing
 *  between it and anyone who holds it — and one studio's HR paperwork should not
 *  even share a namespace with another's.
 *
 *  The key is STORED on the request, never recomputed, so objects written under
 *  the old prefix keep resolving and only new uploads take this one. */
export function supportingDocumentKey(
  tenantId: string,
  staffUserId: string,
  requestId: string,
  uploadId: string,
  extension: string,
): string {
  return tenantKey(tenantId, `supporting-documents/${staffUserId}/${requestId}/${uploadId}.${extension}`)
}

// ── The instructor's own transitions ───────────────────────────────────────

/** Why a withdraw, cancel or admin decision is refused — shared by both checks below. */
type LeaveTransitionRefusalCode = 'leave_not_pending' | 'leave_not_approved' | 'leave_already_started'

/**
 * Withdraw abandons a request still awaiting a decision; cancel gives back
 * leave that was approved but has not started yet. Both return the days to the
 * Pool automatically: Committed is a sum over rows, so the row simply stops
 * being counted.
 */
export function checkOwnLeaveTransition(
  action: 'withdraw' | 'cancel',
  row: { status: LeaveStatus; startDate: PlainDate },
  today: PlainDate,
): { ok: true; status: 'withdrawn' | 'cancelled' } | { ok: false; code: LeaveTransitionRefusalCode; message: string } {
  if (action === 'withdraw') {
    if (row.status !== 'pending') {
      return {
        ok: false,
        code: 'leave_not_pending',
        message: 'Only a request that is still pending can be withdrawn.',
      }
    }
    return { ok: true, status: 'withdrawn' }
  }
  if (row.status !== 'approved') {
    return {
      ok: false,
      code: 'leave_not_approved',
      message: 'Only approved leave can be cancelled.',
    }
  }
  if (daysBetween(today, row.startDate) < 1) {
    return {
      ok: false,
      code: 'leave_already_started',
      // Not "ask an admin": nobody can undo it once it has started.
      message: 'Leave that has already started cannot be cancelled.',
    }
  }
  return { ok: true, status: 'cancelled' }
}

// ── The admin's decisions ──────────────────────────────────────────────────

export type AdminLeaveAction = 'approve' | 'reject' | 'revoke'

const DECIDED = { approve: 'approved', reject: 'rejected' } as const

/**
 * What an admin may do to a request, and when.
 *
 * Approve and reject settle a request that is still awaiting a decision, and
 * nothing else — a request that was already decided, withdrawn or cancelled is
 * finished. Revoke takes back leave that was approved but has NOT started; once
 * the first day arrives the absence has happened, so nobody — admin included —
 * can undo it.
 *
 * None of these need bookkeeping against the Pool. Taken and Committed are sums
 * over rows, so a rejected or revoked row simply stops counting.
 */
export function checkAdminLeaveDecision(
  action: AdminLeaveAction,
  row: { status: LeaveStatus; startDate: PlainDate },
  today: PlainDate,
):
  | { ok: true; status: 'approved' | 'rejected' | 'revoked' }
  | { ok: false; code: LeaveTransitionRefusalCode; message: string } {
  if (action === 'revoke') {
    if (row.status !== 'approved') {
      return {
        ok: false,
        code: 'leave_not_approved',
        message: 'Only approved leave can be revoked.',
      }
    }
    if (daysBetween(today, row.startDate) < 1) {
      return {
        ok: false,
        code: 'leave_already_started',
        message: 'This leave has already started. Leave in the past cannot be revoked.',
      }
    }
    return { ok: true, status: 'revoked' }
  }
  if (row.status !== 'pending') {
    return {
      ok: false,
      code: 'leave_not_pending',
      message: `This request is already ${row.status}. Only a pending request can be ${DECIDED[action]}.`,
    }
  }
  return { ok: true, status: DECIDED[action] }
}
