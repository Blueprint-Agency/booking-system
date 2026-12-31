import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lte, ne, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { afterCommit, db } from '../../db'
import { leavePools, leaveRequests } from '../../db/schema/leave'
import { instructors, leaveConflicts } from '../../db/schema/catalog'
import { globalPolicy } from '../../db/schema/policy'
import { staffUsers } from '../../db/schema/identity'
import { classes, ptSessions } from '../../db/schema/schedule'
import {
  conflictMessage,
  findOccupancyConflicts,
  leaveDaysPhrase,
  lockOccupancy,
  type OccupancyConflict,
} from '../schedule/occupancy'
import type { Tx } from '../schedule/roster'
import { formatDateRange } from '../attention/format'
import { recordUpdate } from '../attention/updates'
import { emailEveryAdmin, sendTemplatedEmail } from '../notifications/send'
import { reportError } from '../../shared/logger'
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../shared/errors'
import { deleteUnreferencedObject, r2Bucket, putObject, signedObjectUrl } from '../../lib/r2'
import { tenantKey } from '../../lib/object-key'
import { now as clockNow } from '../../lib/clock'
import { localDate } from '../../lib/studio-time'
import { emailWhen } from '../notifications/email-dates'
import { requireTenantUrl } from '../tenants/urls'
import { tenantTimezone } from '../tenants/tenants'
import { sessionsHeldOver, type HeldSession } from './held-sessions'
import * as rules from './rules'

/** Today on the studio's clock, at the app's own instant. */
const studioToday = async (tenantId: string) => localDate(await tenantTimezone(tenantId), clockNow())

/**
 * Leave requests a staff member files for themselves — an instructor or an
 * admin, on equal terms (be/docs/adr/0009).
 *
 * Every rule lives in `./rules.ts`; this module only fetches what those rules
 * need and writes the row. The one rule it can't ask a pure function for is the
 * clash, and even that reuses machinery: `findOccupancyConflicts` is the same
 * lookup that stops an instructor being double-booked, asked in reverse. It
 * already excludes cancelled and non-active events, so a cancelled class
 * correctly does not block leave. An admin teaches nothing, so for them it
 * finds only their own leave.
 *
 * **Leave Conflicts and the study Leave Cap are instructor-only.** They protect
 * teaching cover, which an admin is not part of: an admin's leave is never
 * refused by them, never counted toward them, and never in a conflict pair.
 * Which of the two someone is comes from their role, not from whether an
 * `instructors` row exists — an instructor promoted to admin keeps theirs.
 *
 * Approve / reject / revoke live here too (`decideLeaveRequest`), but are only
 * ever reachable through the admin route subtree — see routes/portal/admin/leave.ts.
 */

export type LeaveRequestRow = typeof leaveRequests.$inferSelect

/** One Leave Type's year as the staff member's own page reads it. The three
 *  grant figures are shown apart so a one-off surplus is distinguishable from
 *  the yearly figure: Assigned is what the profile says, Carried is what
 *  survived last year, and Pool is what leave is actually drawn from — after an
 *  admin's adjustment the Pool need not equal the other two summed. */
export interface LeaveBalance {
  type: rules.LeaveType
  /** The yearly figure on the staff member's profile. */
  assigned_days: number
  /** Of the Pool, how much came from last year. Only annual ever carries. */
  carried_days: number
  /** This Leave Year's Pool for this type — what Remaining counts down from. */
  pool_days: number
  /** Taken — approved days only, what has actually been used. */
  taken_days: number
  /** Awaiting a decision. Part of Committed, not part of Taken. */
  pending_days: number
  /** Pool − Committed: what can still be applied for, pending included. May be
   *  negative if the figure was lowered below what is already Committed. */
  remaining_days: number
}

/** numeric(4,1) comes back as a string. */
const toDaysRow = (r: LeaveRequestRow): rules.LeaveDaysRow => ({
  type: r.type,
  leaveYear: r.leaveYear,
  status: r.status,
  days: Number(r.days),
})

const LEAVE_TYPES = ['annual', 'medical', 'study'] as const

/** One Leave Type's grant for a year: the Pool, how much of it was carried, and
 *  the Assigned Days it was composed from. Assigned is read live from the
 *  profile rather than stored on the row — with Carried it is what the year was
 *  worth untouched, which is the ceiling an admin's adjustment is bounded by. */
interface LeavePool {
  assigned: number
  pool: number
  carried: number
}

/**
 * This staff member's Pool for `leaveYear`, every Leave Type — materialised on
 * this read if the year has never been read before. There is no 1 January job;
 * this IS the job, and it runs when someone first asks, which is also why a new
 * Leave Type needs no backfill: the missing row is written the first time
 * anyone reads the year, carrying the same 0 a backfill would have written.
 *
 * Every caller that needs a Pool comes through here, and it reads, calls and
 * writes — **no arithmetic**. Last year's Remaining is `rules.leavePoolFigures`,
 * what survives the year boundary is `rules.carriedDays` (which is where medical
 * is refused a carry, and where a negative Remaining is clamped), and composing
 * the two is `rules.poolDays`.
 *
 * Carried comes from the previous year's **stored** Pool minus its Committed
 * days. No stored Pool for that year — a new joiner, or a year nobody ever
 * opened — carries 0 and looks no further back, which is what makes the chain
 * finite rather than recursive to the beginning of time.
 *
 * A **future** Leave Year is computed and NOT written. Annual leave must start
 * after today, so someone filing next January's leave in August would
 * otherwise freeze next year's Pool at Carried = 0 and the real rollover could
 * never apply their carry. The figure is honest to submit against; it becomes a
 * row when the year arrives.
 *
 * Three things about the transaction:
 *
 *  - The locked select of the staff row is the FIRST statement that touches
 *    this person's leave. It is one row per person, so two people never wait on
 *    each other. `no key update`, not `update`: it serialises this person's
 *    leave writes against each other without blocking the foreign-key checks
 *    every other insert naming this staff member takes.
 *  - The tenant filter doubles as the permission check: a staff id belonging to
 *    another studio is `staff_not_found` here, so no Pool of theirs is ever
 *    read, materialised or adjusted from this tenant's side.
 *  - Insert-ignoring-conflicts and re-reading (rather than trusting the insert)
 *    means a concurrent first read cannot produce a second Pool or a failure —
 *    whichever writer won, this returns the Pool that is actually stored.
 */
async function leavePoolsFor(
  tx: Tx,
  tenantId: string,
  staffUserId: string,
  leaveYear: number,
  /** The Leave Year it is now on the studio's clock, read before the transaction opened. */
  thisYear: number,
): Promise<Record<rules.LeaveType, LeavePool>> {
  const [person] = await tx
    .select({
      annual: staffUsers.annualLeaveDays,
      medical: staffUsers.medicalLeaveDays,
      study: staffUsers.studyLeaveDays,
    })
    .from(staffUsers)
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, staffUserId)))
    .for('no key update')
    .limit(1)
  if (!person) throw new NotFoundError('staff_not_found')

  // `global_policy` is one row per tenant, so the carry-over cap has to be read
  // for the staff member's own studio; an unqualified `limit(1)` would apply
  // whichever studio's row came back first.
  const [policy] = await tx
    .select({ carryOverCapDays: globalPolicy.leaveCarryOverCapDays })
    .from(globalPolicy)
    .where(eq(globalPolicy.tenantId, tenantId))
    .limit(1)
  if (!policy) throw new NotFoundError('policy_not_seeded')

  // The year immediately before this one, and nothing before that.
  const previousYear = leaveYear - 1
  const previousPools = new Map(
    (
      await tx
        .select({ type: leavePools.type, days: leavePools.days })
        .from(leavePools)
        .where(
          and(
            eq(leavePools.tenantId, tenantId),
            eq(leavePools.staffUserId, staffUserId),
            eq(leavePools.leaveYear, previousYear),
          ),
        )
    ).map(r => [r.type, Number(r.days)]),
  )
  // No Pool last year means nothing can carry, so the rows are not worth asking for.
  const previousRows =
    previousPools.size === 0
      ? []
      : (
          await tx
            .select()
            .from(leaveRequests)
            .where(
              and(
                eq(leaveRequests.tenantId, tenantId),
                eq(leaveRequests.staffUserId, staffUserId),
                eq(leaveRequests.leaveYear, previousYear),
              ),
            )
        ).map(toDaysRow)

  const carriedInto = (type: rules.LeaveType): number => {
    const previousPool = previousPools.get(type)
    if (previousPool === undefined) return 0
    return rules.carriedDays(
      type,
      rules.leavePoolFigures(type, previousPool, previousRows, previousYear).remaining,
      policy.carryOverCapDays,
    )
  }
  // One shape per type, off the staff row — the Assigned figure for every type
  // is a column on that row, which is what keeps this uniform.
  const freshFor = (type: rules.LeaveType): LeavePool => {
    const carried = carriedInto(type)
    const assigned = person[type]
    return { assigned, pool: rules.poolDays(assigned, carried), carried }
  }
  const fresh: Record<rules.LeaveType, LeavePool> = {
    annual: freshFor('annual'),
    medical: freshFor('medical'),
    study: freshFor('study'),
  }

  // A Leave Year that has not arrived is computed, never frozen. See above.
  if (leaveYear > thisYear) return fresh

  await tx
    .insert(leavePools)
    .values(
      LEAVE_TYPES.map(type => ({
        tenantId,
        staffUserId,
        type,
        leaveYear,
        days: fresh[type].pool.toFixed(1),
        carriedDays: fresh[type].carried.toFixed(1),
      })),
    )
    .onConflictDoNothing()

  // Pool and Carried both come back from the row, never recomputed. An admin's
  // adjustment back-solves the Pool from a Remaining, so a stored Pool is
  // deliberately NOT Assigned + Carried; recomputing Carried alongside
  // it would report a number that contradicts the Pool it is meant to explain.
  // Assigned is the profile's live figure either way — it is not part of the
  // freeze, and it is what the adjustment ceiling is measured from.
  const stored = new Map(
    (
      await tx
        .select({
          type: leavePools.type,
          days: leavePools.days,
          carriedDays: leavePools.carriedDays,
        })
        .from(leavePools)
        .where(
          and(
            eq(leavePools.tenantId, tenantId),
            eq(leavePools.staffUserId, staffUserId),
            eq(leavePools.leaveYear, leaveYear),
          ),
        )
    ).map(r => [
      r.type,
      { assigned: person[r.type], pool: Number(r.days), carried: Number(r.carriedDays) },
    ]),
  )
  return {
    annual: stored.get('annual') ?? fresh.annual,
    medical: stored.get('medical') ?? fresh.medical,
    study: stored.get('study') ?? fresh.study,
  }
}

// ── The admin's view of one staff member's year ───────────────────────────

/** One Leave Type's year as the admin staff profile RESPONSE carries it —
 *  snake_case, a subset, and an API contract. `rules.LeavePoolFigures` is the
 *  camelCase computation it is shaped from; this is not that type renamed, and
 *  the two are free to diverge. Assigned Days are on the profile itself; these
 *  three are the year in flight, and after an adjustment `pool_days` may exceed
 *  Assigned + Carried — that is the adjustment, honestly reported, not a drift. */
export interface LeaveFiguresResponse {
  carried_days: number
  pool_days: number
  remaining_days: number
}
export type StaffLeaveFigures = Record<rules.LeaveType, LeaveFiguresResponse>

/** Which Leave Year "now" is. The only one an admin may adjust: a future year
 *  has no stored Pool and a past one is frozen history. */
const currentLeaveYear = async (tenantId: string) => rules.leaveYearOf(await studioToday(tenantId))

async function yearRows(tx: Tx, tenantId: string, staffUserId: string, leaveYear: number) {
  return (
    await tx
      .select()
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.tenantId, tenantId),
          eq(leaveRequests.staffUserId, staffUserId),
          eq(leaveRequests.leaveYear, leaveYear),
        ),
      )
  ).map(toDaysRow)
}

async function figuresFor(
  tx: Tx,
  tenantId: string,
  staffUserId: string,
  leaveYear: number,
  thisYear: number,
): Promise<StaffLeaveFigures> {
  const pools = await leavePoolsFor(tx, tenantId, staffUserId, leaveYear, thisYear)
  return figuresOf(pools, await yearRows(tx, tenantId, staffUserId, leaveYear), leaveYear)
}

function figuresOf(
  pools: Record<rules.LeaveType, Pick<LeavePool, 'pool' | 'carried'>>,
  rows: rules.LeaveDaysRow[],
  leaveYear: number,
): StaffLeaveFigures {
  const of = (type: rules.LeaveType): LeaveFiguresResponse => {
    const f = rules.leavePoolFigures(type, pools[type].pool, rows, leaveYear)
    return { carried_days: pools[type].carried, pool_days: f.pool, remaining_days: f.remaining }
  }
  return { annual: of('annual'), medical: of('medical'), study: of('study') }
}

/**
 * This Leave Year's figures for each of these staff members — what the admin
 * staff list shows so the edit form prefills without a second call.
 *
 * Whoever's year is already stored is read with everyone else's, in one read of
 * the Pools and one of the requests, and locks nobody. A year nobody has asked
 * for yet goes through `leavePoolsFor`, a read that writes: it is materialised
 * under the usual per-person lock rather than being guessed at. Those locks are
 * taken in id order, the same order `assertNotLastAdmin` locks admin rows in, so
 * a staff list and a demotion running together cannot deadlock.
 *
 * A studio with no policy row yet has no carry-over cap to compose a Pool
 * with, so it gets no figures rather than a failed read: this runs under the
 * staff list and every staff profile, which must keep working for a studio
 * whose policy has not been seeded. The portal says the figures are
 * unavailable.
 */
async function currentLeaveFigures(
  tenantId: string,
  staffUserIds: readonly string[],
): Promise<Map<string, StaffLeaveFigures>> {
  if (staffUserIds.length === 0) return new Map()
  const [policy] = await db
    .select({ id: globalPolicy.id })
    .from(globalPolicy)
    .where(eq(globalPolicy.tenantId, tenantId))
    .limit(1)
  if (!policy) return new Map()
  const leaveYear = await currentLeaveYear(tenantId)
  const [storedPools, requests] = await Promise.all([
    db
      .select({
        staffUserId: leavePools.staffUserId,
        type: leavePools.type,
        days: leavePools.days,
        carriedDays: leavePools.carriedDays,
      })
      .from(leavePools)
      .where(
        and(
          eq(leavePools.tenantId, tenantId),
          inArray(leavePools.staffUserId, [...staffUserIds]),
          eq(leavePools.leaveYear, leaveYear),
        ),
      ),
    db
      .select()
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.tenantId, tenantId),
          inArray(leaveRequests.staffUserId, [...staffUserIds]),
          eq(leaveRequests.leaveYear, leaveYear),
        ),
      ),
  ])
  const poolsOf = new Map<string, Partial<Record<rules.LeaveType, Pick<LeavePool, 'pool' | 'carried'>>>>()
  for (const p of storedPools) {
    poolsOf.set(p.staffUserId, {
      ...poolsOf.get(p.staffUserId),
      [p.type]: { pool: Number(p.days), carried: Number(p.carriedDays) },
    })
  }

  const out = new Map<string, StaffLeaveFigures>()
  const unread: string[] = []
  for (const id of staffUserIds) {
    const { annual, medical, study } = poolsOf.get(id) ?? {}
    if (annual && medical && study) {
      const rows = requests.filter(r => r.staffUserId === id).map(toDaysRow)
      out.set(id, figuresOf({ annual, medical, study }, rows, leaveYear))
    } else unread.push(id)
  }
  if (unread.length === 0) return out
  await db.transaction(async tx => {
    for (const id of unread.sort()) out.set(id, await figuresFor(tx, tenantId, id, leaveYear, leaveYear))
  })
  return out
}

/**
 * Attach this Leave Year's Carried / Pool / Remaining to every row in a list of
 * staff rows, so the admin edit form prefills without a second call. Every
 * staff member has leave, admins included, so every row gets figures.
 *
 * Generic over the row rather than importing the staff profile type: leave knows
 * what leave figures are, and nothing here needs to know what else a staff row
 * carries.
 */
export async function withLeaveFigures<T extends { id: string }>(
  tenantId: string,
  rows: T[],
): Promise<(T & { leave?: StaffLeaveFigures })[]> {
  const figures = await currentLeaveFigures(
    tenantId,
    rows.map(r => r.id),
  )
  return rows.map(r => {
    const leave = figures.get(r.id)
    return leave ? { ...r, leave } : r
  })
}

export interface AdjustRemainingInput {
  staffUserId: string
  /** The Remaining this staff member should have. Omitted types are left alone. */
  annual?: number
  medical?: number
  study?: number
}

/**
 * An admin correcting a live Leave Year: they type the Remaining, and the Pool
 * is back-solved from it (`rules.poolForRemaining`) so that the number they typed
 * is the number the staff member then sees.
 *
 * Carried is left exactly as stored. Assigned, Carried and the new Pool are then
 * three honest numbers whose sum no longer has to agree — which is the point of
 * an adjustment, and why Carried is stored rather than recomputed.
 *
 * The ceiling is Assigned + Carried, NOT the stored Pool: a previous adjustment
 * may have moved the Pool, and bounding against a number this same operation
 * writes would make it a one-way ratchet — a figure typed too low could never be
 * put back until January. See `rules.checkRemainingAdjustment`.
 *
 * Runs under the SAME per-person lock the submission path takes, taken by
 * `leavePoolsFor` as the transaction's first statement: an adjustment and a
 * submission cannot both read the same "before".
 */
export async function adjustRemainingDays(
  tenantId: string,
  input: AdjustRemainingInput,
): Promise<StaffLeaveFigures> {
  const leaveYear = await currentLeaveYear(tenantId)
  return db.transaction(async tx => {
    const pools = await leavePoolsFor(tx, tenantId, input.staffUserId, leaveYear, leaveYear)
    const rows = await yearRows(tx, tenantId, input.staffUserId, leaveYear)

    for (const type of LEAVE_TYPES) {
      const desired = input[type]
      if (desired === undefined) continue
      const check = rules.checkRemainingAdjustment(
        type,
        desired,
        rules.poolDays(pools[type].assigned, pools[type].carried),
      )
      if (!check.ok) throw new BadRequestError(check.code, { message: check.message })
      const committed = rules.sumLeaveDays(rows, {
        type,
        leaveYear,
        statuses: rules.COMMITTED_STATUSES,
      })
      await tx
        .update(leavePools)
        .set({ days: rules.poolForRemaining(desired, committed).toFixed(1), updatedAt: new Date() })
        .where(
          and(
            eq(leavePools.tenantId, tenantId),
            eq(leavePools.staffUserId, input.staffUserId),
            eq(leavePools.type, type),
            eq(leavePools.leaveYear, leaveYear),
          ),
        )
    }
    return figuresFor(tx, tenantId, input.staffUserId, leaveYear, leaveYear)
  })
}

/** Nothing but naming: `rules.leavePoolFigures` does the counting, this maps its
 *  figures onto the response fields. No arithmetic belongs in here. */
function balances(
  pool: Record<rules.LeaveType, LeavePool>,
  rows: rules.LeaveDaysRow[],
  leaveYear: number,
): LeaveBalance[] {
  return LEAVE_TYPES.map(type => {
    const f = rules.leavePoolFigures(type, pool[type].pool, rows, leaveYear)
    return {
      type: f.type,
      assigned_days: pool[type].assigned,
      carried_days: pool[type].carried,
      pool_days: f.pool,
      taken_days: f.taken,
      pending_days: f.pending,
      remaining_days: f.remaining,
    }
  })
}

/** The staff member's own page: every type's balance for `leaveYear`, plus their
 *  whole history (all years — the balances are the year-scoped part).
 *
 *  Which year "no year" means is a domain question, so it is answered here and
 *  not in the route: the leave year today falls in on the studio's clock.
 *
 *  A read that writes: this is where a Leave Year's Pool is first materialised,
 *  so it runs in a transaction under the staff member's lock. */
export async function getOwnLeave(
  tenantId: string,
  staffUserId: string,
  year?: number,
): Promise<{ leave_year: number; balances: LeaveBalance[]; requests: LeaveRequestRow[] }> {
  const thisYear = await currentLeaveYear(tenantId)
  const leaveYear = year ?? thisYear
  return db.transaction(async tx => {
    const pool = await leavePoolsFor(tx, tenantId, staffUserId, leaveYear, thisYear)
    const rows = await tx
      .select()
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.tenantId, tenantId),
          eq(leaveRequests.staffUserId, staffUserId),
        ),
      )
      .orderBy(desc(leaveRequests.startDate), desc(leaveRequests.createdAt))
    return {
      leave_year: leaveYear,
      balances: balances(pool, rows.map(toDaysRow), leaveYear),
      requests: rows,
    }
  })
}

export interface SubmitLeaveInput {
  staffUserId: string
  type: rules.LeaveType
  startDate: rules.PlainDate
  endDate: rules.PlainDate
  /** `morning` / `afternoon` on a single date; a range must be full days. */
  halfDay?: rules.LeaveHalfDay
  reason: string
}

/**
 * What a refused submission tells them to do about the sessions in the way. The
 * sentence before it names the first, and "it" is that one: theirs to cancel, or
 * an admin's. What an instructor may cancel is a class they lead
 * (bookings/cancel-class.ts) and a private session they run that has not
 * started (pt-sessions/cancel.ts), each with its Instructor Permission — never
 * one they only support, a workshop or a corporate session.
 */
async function whatToDoAbout(
  tx: Tx,
  tenantId: string,
  staffUserId: string,
  events: readonly OccupancyConflict[],
  now: Date,
): Promise<string> {
  const idsOf = (kind: OccupancyConflict['kind']) => events.filter(e => e.kind === kind).map(e => e.id)
  const [profile] = await tx
    .select({ permissions: instructors.permissions })
    .from(instructors)
    .where(and(eq(instructors.tenantId, tenantId), eq(instructors.staffUserId, staffUserId)))
    .limit(1)
  const mine = new Set<string>()
  if (profile?.permissions.includes('schedule_classes')) {
    const led = await tx
      .select({ id: classes.id })
      .from(classes)
      .where(
        and(eq(classes.tenantId, tenantId), inArray(classes.id, idsOf('class')), eq(classes.mainInstructorId, staffUserId)),
      )
    for (const c of led) mine.add(c.id)
  }
  if (profile?.permissions.includes('take_pt_bookings')) {
    const run = await tx
      .select({ id: ptSessions.id })
      .from(ptSessions)
      .where(
        and(
          eq(ptSessions.tenantId, tenantId),
          inArray(ptSessions.id, idsOf('pt_session')),
          eq(ptSessions.instructorId, staffUserId),
          gt(ptSessions.startsAt, now),
          // Cancelled through its request, so not once that went with a deleted member.
          isNotNull(ptSessions.ptRequestId),
        ),
      )
    for (const s of run) mine.add(s.id)
  }
  if (!mine.has(events[0]!.id)) {
    return 'Ask an admin to move it, cancel it or take you off it before requesting leave.'
  }
  return events.every(e => mine.has(e.id))
    ? 'Cancel it before requesting leave.'
    : 'Cancel it before requesting leave. Ask an admin about the ones you can’t cancel yourself.'
}

/**
 * The Pool read, the clash check and the insert are one transaction,
 * serialised per person by locking that person's OWN staff row (inside
 * `leavePoolsFor`). Without that, two requests that each fit the remaining
 * Remaining can both read the same "before" and both be accepted — the very
 * over-commitment "pending counts against your Pool" exists to stop.
 *
 * The lock is on a row, not on the leave rows: what has to be kept out is a row
 * that does not exist yet, and an absent row cannot be locked.
 *
 * An instructor's submission takes one lock before that: the rule lock on
 * `instructors`, which is what the Leave Conflicts and the study Leave Cap are
 * serialised by. An admin is subject to neither and takes only their own.
 *
 * Before either, the person's occupancy (`lockOccupancy`), which a class or
 * session saved for them takes too: the two are decided one after the other,
 * and the second one's clash check sees the first.
 */
export async function submitLeaveRequest(
  tenantId: string,
  input: SubmitLeaveInput,
): Promise<
  LeaveRequestRow & {
    /** Medical leave only: what they are still on over those days, which an admin has to cover. */
    sessionsToCover: HeldSession[]
  }
> {
  // The app's clock, and the studio's zone: read before the transaction opens, so
  // nothing inside it needs a second connection.
  const now = clockNow()
  const timezone = await tenantTimezone(tenantId)
  const today = localDate(timezone, now)
  const leaveYear = rules.leaveYearOf(input.startDate)
  const halfDay = input.halfDay ?? 'none'

  const filed = await db.transaction(async tx => {
    // The applicant is a staff member OF THIS STUDIO. Read first because the
    // caps, the declared pairs and the study-leave lock below are all
    // per-tenant — and only apply to an instructor.
    const [applicant] = await tx
      .select({ id: staffUsers.id, role: staffUsers.role })
      .from(staffUsers)
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, input.staffUserId)))
      .limit(1)
    if (!applicant) throw new NotFoundError('staff_not_found')
    const teaches = applicant.role === 'instructor'

    await lockOccupancy(tx, tenantId, [{ kind: 'instructor', id: input.staffUserId }])

    // Who this instructor is in a declared **Leave Conflict** with. An ARCHIVED
    // partner is not in the set — their conflicts refuse nothing — and nor is
    // one since promoted to admin; the join to an active instructor staff row
    // is what enforces both. Read before the lock, because it is what decides
    // which rows the lock has to cover.
    // ponytail: unlocked, so a pair declared by a policy save running RIGHT NOW
    // can be missed by a submission already in flight — the same window in which
    // "declaring a conflict never revokes leave already approved" applies, one
    // request wide. Closing it needs the lock before the read, which cannot be
    // ordered by staff user id and so trades this for a deadlock. Take a table
    // lock on `leave_conflicts` here if it ever matters.
    const partnerIds = !teaches
      ? []
      : (
          await tx
            .select({ id: staffUsers.id })
            .from(leaveConflicts)
            .innerJoin(
              staffUsers,
              or(
                and(
                  eq(leaveConflicts.instructorAId, input.staffUserId),
                  eq(staffUsers.id, leaveConflicts.instructorBId),
                ),
                and(
                  eq(leaveConflicts.instructorBId, input.staffUserId),
                  eq(staffUsers.id, leaveConflicts.instructorAId),
                ),
              ),
            )
            .where(
              and(
                eq(leaveConflicts.tenantId, tenantId),
                eq(staffUsers.status, 'active'),
                eq(staffUsers.role, 'instructor'),
              ),
            )
        ).map(r => r.id)

    // Then, for an instructor, the rule lock. Locking
    // only the applicant's own row is not enough — two instructors in a
    // declared pair submitting the same dates take two different locks, both
    // read a clear calendar and both pass. So the applicant AND their partners
    // are locked, in staff-user-id order so two transactions cannot deadlock —
    // the same order the policy save takes its instructor locks in
    // (services/policy/update.ts). A study request serialises study submissions
    // studio-wide, because that cap counts every instructor. An instructor with
    // no declared conflicts locks nothing but themselves.
    if (teaches) {
      await tx
        .select({ id: instructors.staffUserId })
        .from(instructors)
        .where(
          input.type === 'study'
            ? eq(instructors.tenantId, tenantId)
            : and(
                eq(instructors.tenantId, tenantId),
                inArray(instructors.staffUserId, [input.staffUserId, ...partnerIds]),
              ),
        )
        .orderBy(asc(instructors.staffUserId))
        .for('update')
    }

    // Takes this person's own row lock and returns the Pool this submission is
    // measured against, materialising it if this is the first anyone has
    // touched `leaveYear`, all under that one lock.
    const pool = await leavePoolsFor(tx, tenantId, input.staffUserId, leaveYear, rules.leaveYearOf(today))

    // The query narrows to this tenant, person and leave year; which statuses
    // and which type count is the pure rule's business.
    const existing = await tx
      .select()
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.tenantId, tenantId),
          eq(leaveRequests.staffUserId, input.staffUserId),
          eq(leaveRequests.leaveYear, leaveYear),
        ),
      )

    const check = rules.checkLeaveSubmission({
      type: input.type,
      startDate: input.startDate,
      endDate: input.endDate,
      halfDay,
      today,
      pool: pool[input.type].pool,
      committedDays: rules.sumLeaveDays(existing.map(toDaysRow), {
        type: input.type,
        leaveYear,
        statuses: rules.COMMITTED_STATUSES,
      }),
    })
    if (!check.ok) throw new BadRequestError(check.code, { message: check.message })

    // The **Leave Conflicts** and the **Leave Cap** — an instructor's only. The
    // queries narrow — this instructor's declared partners, the study cap, and
    // every OTHER instructor's occupying leave overlapping the requested dates —
    // and `rules.checkLeaveCaps` decides which of those rows each rule counts,
    // and whether the peak clears it. An admin's leave is not among the peers:
    // it is never counted toward the cap.
    let capWarning = ''
    if (teaches) {
      const [caps] = await tx
        .select({ study: globalPolicy.studyLeaveCap })
        .from(globalPolicy)
        .where(eq(globalPolicy.tenantId, tenantId))
        .limit(1)
      if (!caps) throw new NotFoundError('policy_not_seeded')
      const peers = (
        await tx
          .select({
            staffUserId: leaveRequests.staffUserId,
            name: staffUsers.name,
            type: leaveRequests.type,
            startDate: leaveRequests.startDate,
            endDate: leaveRequests.endDate,
            halfDay: leaveRequests.halfDay,
          })
          .from(leaveRequests)
          .innerJoin(staffUsers, eq(staffUsers.id, leaveRequests.staffUserId))
          .where(
            and(
              // The peers a cap counts are this studio's. Another studio's
              // absences must never make a class here impossible to staff.
              eq(leaveRequests.tenantId, tenantId),
              ne(leaveRequests.staffUserId, input.staffUserId),
              eq(staffUsers.role, 'instructor'),
              // Someone archived covers no classes, so their absence takes no place.
              eq(staffUsers.status, 'active'),
              // Pending counts, exactly as it does for the Pool: the first to
              // submit holds the day. A rejection frees it at that moment.
              inArray(leaveRequests.status, [...rules.OCCUPYING_STATUSES]),
              lte(leaveRequests.startDate, input.endDate),
              gte(leaveRequests.endDate, input.startDate),
            ),
          )
      ).map(p => ({
        instructorId: p.staffUserId,
        instructorName: p.name,
        type: p.type,
        ...rules.leaveWindow(timezone, p.startDate, p.endDate, p.halfDay),
      }))
      const capInput = {
        type: input.type,
        conflictPartnerIds: partnerIds,
        window: rules.leaveWindow(timezone, input.startDate, input.endDate, halfDay),
        timezone,
        peers,
        studyCap: caps.study,
      }
      const capped = rules.checkLeaveCaps(capInput)
      if (!capped.ok) throw new ConflictError(capped.code, { message: capped.message })
      // Medical is never refused, so a breached Leave Conflict — or an over-cap
      // medical absence — has to reach the admins another way, in time to
      // arrange cover (§17). The same measurement the refusal above uses, as a
      // sentence — empty for everything that cleared.
      capWarning = rules.leaveCapWarning(capInput)
    }

    // The clash rule, in reverse: ask occupancy what this person is already on
    // across the requested days (only the requested HALF, if it is a half day),
    // and keep only what has yet to finish. An admin is on no sessions, so for
    // them this finds only their own leave.
    // Runs on THIS transaction's connection, not the pool. A transaction that
    // awaits a second connection deadlocks the pool once enough of them are in
    // flight at once, and a wedged pool takes down every route, not just leave.
    const window = rules.leaveWindow(timezone, input.startDate, input.endDate, halfDay)
    const overlapping = await findOccupancyConflicts(
      tenantId,
      { kind: 'instructor', id: input.staffUserId },
      window,
      undefined,
      tx,
    )
    const conflicts = rules.futureConflicts(overlapping, now)
    // Leave occupies a person, so their OWN pending/approved leave comes back
    // here too. That is not a booking to cancel, so it gets its own sentence —
    // and a real event, being the actionable one, wins when both turn up.
    const events = conflicts.filter(c => c.kind !== 'leave')
    // Each of them by name, for the refusal, the applicant and the admins.
    const held = events.length > 0 ? await sessionsHeldOver(tenantId, { staffId: input.staffUserId, ...window }, now, tx) : []
    // Being ill is never refused for sessions still held: they stay on the
    // schedule, and the admins are told which need a substitute. Leave filed
    // twice over the same days still is.
    const ill = input.type === 'medical'
    if (ill ? conflicts.length > events.length : conflicts.length > 0) {
      const first = (ill ? conflicts.find(c => c.kind === 'leave') : conflicts[0])!
      throw new ConflictError('leave_clash', {
        message:
          events.length > 0 && !ill
            ? `${conflictMessage('Your schedule', events, timezone)} ${await whatToDoAbout(tx, tenantId, input.staffUserId, events, now)}`
            : `You already have leave ${leaveDaysPhrase(first, timezone)}. Withdraw or cancel that ` +
              `request before filing another over the same dates.`,
        conflicts,
        sessions: ill ? [] : held.map(heldSessionJson),
      })
    }
    // Leave that has ended blocks nothing above, so the same illness filed twice
    // afterwards would be drawn from the Pool twice. Only against medical leave:
    // someone ill on annual leave that is over still records it.
    const ended = ill ? overlapping.filter(c => c.kind === 'leave' && !conflicts.includes(c)) : []
    if (ended.length > 0) {
      const [recorded] = await tx
        .select({ id: leaveRequests.id })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.tenantId, tenantId),
            inArray(leaveRequests.id, ended.map(c => c.id)),
            eq(leaveRequests.type, 'medical'),
          ),
        )
        .limit(1)
      const twice = ended.find(c => c.id === recorded?.id)
      if (twice) {
        throw new ConflictError('leave_clash', {
          message:
            `You already have medical leave ${leaveDaysPhrase(twice, timezone)}. ` +
            `File only the days that request does not cover.`,
          conflicts: [twice],
          sessions: [],
        })
      }
    }

    const [inserted] = await tx
      .insert(leaveRequests)
      .values({
        tenantId,
        staffUserId: input.staffUserId,
        type: input.type,
        startDate: input.startDate,
        endDate: input.endDate,
        halfDay,
        days: check.days.toFixed(1),
        leaveYear: check.leaveYear,
        reason: input.reason,
      })
      .returning()
    if (!inserted) throw new BadRequestError('leave_request_not_created')
    return { inserted, capWarning, held }
  })

  afterCommit(() => emailAdminsOfSubmission(tenantId, filed.inserted, filed.capWarning, filed.held))
  return { ...filed.inserted, sessionsToCover: filed.held }
}

/** A session still held, as the refusal and the filed request name it. */
export const heldSessionJson = (s: HeldSession) => ({
  kind: s.kind,
  id: s.id,
  title: s.title,
  starts_at: s.startsAt.toISOString(),
  ends_at: s.endsAt.toISOString(),
})

/** Withdraw a pending request, or cancel an approved one that hasn't started.
 *  Both give the days back with no arithmetic: Committed is a sum over rows. */
export async function transitionOwnLeaveRequest(
  tenantId: string,
  action: 'withdraw' | 'cancel',
  staffUserId: string,
  id: string,
): Promise<LeaveRequestRow> {
  const [row] = await db
    .select()
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.tenantId, tenantId),
        eq(leaveRequests.id, id),
        eq(leaveRequests.staffUserId, staffUserId),
      ),
    )
    .limit(1)
    .for('no key update')
  if (!row) throw new NotFoundError('leave_request_not_found')

  const check = rules.checkOwnLeaveTransition(action, row, await studioToday(tenantId))
  if (!check.ok) throw new ConflictError(check.code, { message: check.message })

  const [updated] = await db
    .update(leaveRequests)
    .set({ status: check.status, updatedAt: new Date() })
    .where(and(eq(leaveRequests.tenantId, tenantId), eq(leaveRequests.id, id)))
    .returning()
  if (!updated) throw new NotFoundError('leave_request_not_found')
  await carryReturnedDays(tenantId, updated)
  return updated
}

/**
 * A request that just stopped being Committed gave its days back to its own
 * Leave Year with no arithmetic. If that year is over and the next one's Pool is
 * already stored, that Pool was composed while the days still counted: it, and
 * its Carried, gain what would have carried (`rules.carriedBack`). An
 * adjustment an admin made to it stands, with these days on top.
 *
 * Only a request left pending over 1 January gets here with anything to do:
 * approved leave cannot be undone once it has started. Takes the person's lock,
 * as every read that opens a Pool does, so the next year is opened either before
 * this and corrected here, or after it from the figures as they now are.
 *
 * ponytail: the next year only. A request left pending for more than a year
 * would need the chain walked forward.
 */
async function carryReturnedDays(tenantId: string, row: LeaveRequestRow): Promise<void> {
  if (row.leaveYear >= (await currentLeaveYear(tenantId))) return
  await db.transaction(async tx => {
    await tx
      .select({ id: staffUsers.id })
      .from(staffUsers)
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, row.staffUserId)))
      .for('no key update')
    const poolIn = (leaveYear: number) =>
      and(
        eq(leavePools.tenantId, tenantId),
        eq(leavePools.staffUserId, row.staffUserId),
        eq(leavePools.type, row.type),
        eq(leavePools.leaveYear, leaveYear),
      )
    const [ended] = await tx.select({ days: leavePools.days }).from(leavePools).where(poolIn(row.leaveYear))
    const [next] = await tx.select().from(leavePools).where(poolIn(row.leaveYear + 1))
    const [policy] = await tx
      .select({ cap: globalPolicy.leaveCarryOverCapDays })
      .from(globalPolicy)
      .where(eq(globalPolicy.tenantId, tenantId))
    // No Pool stored for the year that ended carried nothing, and one not yet
    // stored for the next is composed from these figures when it is.
    if (!ended || !next || !policy) return
    const { remaining } = rules.leavePoolFigures(
      row.type,
      Number(ended.days),
      await yearRows(tx, tenantId, row.staffUserId, row.leaveYear),
      row.leaveYear,
    )
    const back = rules.carriedBack(row.type, remaining, Number(row.days), policy.cap)
    if (back === 0) return
    await tx
      .update(leavePools)
      .set({
        days: rules.poolDays(Number(next.days), back).toFixed(1),
        carriedDays: rules.poolDays(Number(next.carriedDays), back).toFixed(1),
        updatedAt: new Date(),
      })
      .where(poolIn(row.leaveYear + 1))
  })
}

// ── The Supporting Document ────────────────────────────────────────────────

/** How long a signed link lives. Long enough to open, short enough that a copied
 *  URL in a chat window is worthless by the time anyone tries it. */
export const SUPPORTING_DOCUMENT_URL_TTL_SECONDS = 300

/** The bucket is optional in env (see lib/r2.ts), so both paths say so
 *  plainly rather than failing as an unexplained 500. */
function requireBucket(): void {
  if (!r2Bucket()) {
    throw new AppError(422, 'document_storage_unavailable', {
      message: 'Document storage is not configured. Ask an admin to set it up.',
    })
  }
}

/**
 * Attach (or replace) the Supporting Document on the caller's OWN request.
 *
 * The row is fetched by id AND staff member, so there is no request but their
 * own to attach to. What the file may be is `rules.checkSupportingDocument`'s
 * call, and the key is written only after the object is safely in the bucket —
 * a failed upload leaves the row pointing at nothing rather than at a missing
 * object.
 */
export async function attachSupportingDocument(input: {
  tenantId: string
  staffUserId: string
  id: string
  contentType: string
  bytes: Uint8Array
}): Promise<LeaveRequestRow> {
  const [row] = await db
    .select()
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.tenantId, input.tenantId),
        eq(leaveRequests.id, input.id),
        eq(leaveRequests.staffUserId, input.staffUserId),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError('leave_request_not_found')
  refuseClosedForDocument(row.status)

  const check = rules.checkSupportingDocument({
    leaveType: row.type,
    contentType: input.contentType,
    size: input.bytes.byteLength,
  })
  if (!check.ok) throw new BadRequestError(check.code, { message: check.message })
  requireBucket()

  const key = rules.supportingDocumentKey(
    input.tenantId,
    row.staffUserId,
    row.id,
    randomUUID(),
    check.extension,
  )
  await putObject(key, input.bytes, input.contentType)

  // Locked only now, after the bucket call: a decision that committed while the
  // file was uploading is read here, and one that comes later waits for this.
  // The two refusals below delete the file just stored, and that first attempt
  // is awaited (up to the 8 s storage deadline) while this transaction still
  // holds the request's row lock, so an admin's decision on it waits behind a
  // slow bucket. Only the retries of a failed delete run in the background.
  const [current] = await db
    .select({ status: leaveRequests.status, key: leaveRequests.supportingDocumentR2Key })
    .from(leaveRequests)
    .where(and(eq(leaveRequests.tenantId, input.tenantId), eq(leaveRequests.id, row.id)))
    .for('update')
  if (!current) {
    await removeUnreferencedObject(input.tenantId, key, row.id)
    throw new NotFoundError('leave_request_not_found')
  }
  const open = rules.checkRequestTakesDocument(current.status)
  if (!open.ok) {
    await removeUnreferencedObject(input.tenantId, key, row.id)
    throw new ConflictError(open.code, { message: open.message })
  }

  const [updated] = await db
    .update(leaveRequests)
    .set({ supportingDocumentR2Key: key, updatedAt: new Date() })
    .where(and(eq(leaveRequests.tenantId, input.tenantId), eq(leaveRequests.id, row.id)))
    .returning()
  const replaced = current.key
  // A key from before the studio prefix is left where it is, as it always was.
  if (replaced?.startsWith(tenantKey(input.tenantId, ''))) {
    afterCommit(() => removeUnreferencedObject(input.tenantId, replaced, row.id))
  }
  return updated!
}

/** Delete a Supporting Document no request points at: a refused upload, or the file a later upload replaced. */
function removeUnreferencedObject(tenantId: string, key: string, leaveRequestId: string): Promise<void> {
  return deleteUnreferencedObject(tenantId, key, {
    message: 'leave document: removing a file no request points at failed',
    context: { leaveRequestId },
  })
}

function refuseClosedForDocument(status: LeaveRequestRow['status']): void {
  const open = rules.checkRequestTakesDocument(status)
  if (!open.ok) throw new ConflictError(open.code, { message: open.message })
}

/**
 * A short-lived signed GET for one Supporting Document.
 *
 * Same visibility rule as the calendar read (`listLeaveCalendar`): an admin
 * sees any of them, an instructor only their own. The ownership check
 * comes BEFORE the "is there one" check, so a colleague cannot even learn
 * whether a Supporting Document exists.
 */
export async function supportingDocumentUrl(
  viewer: LeaveCalendarViewer,
  id: string,
): Promise<{ url: string; expires_in: number }> {
  const [row] = await db
    .select({ staffUserId: leaveRequests.staffUserId, key: leaveRequests.supportingDocumentR2Key })
    .from(leaveRequests)
    .where(and(eq(leaveRequests.tenantId, viewer.tenantId), eq(leaveRequests.id, id)))
    .limit(1)
  if (!row) throw new NotFoundError('leave_request_not_found')
  if (viewer.role === 'instructor' && row.staffUserId !== viewer.staffUserId) {
    throw new ForbiddenError('leave_not_yours', {
      message: 'A Supporting Document is visible to the person who filed it and to admins only.',
    })
  }
  if (!row.key) throw new NotFoundError('document_not_found')
  requireBucket()

  return {
    url: await signedObjectUrl(row.key, SUPPORTING_DOCUMENT_URL_TTL_SECONDS),
    expires_in: SUPPORTING_DOCUMENT_URL_TTL_SECONDS,
  }
}

// ── The admin's queue ──────────────────────────────────────────────────────

export interface AdminLeaveRequest {
  row: LeaveRequestRow
  /** Who filed it. The role is shown beside the name, because the queue holds
   *  admins' requests alongside instructors'. */
  applicant: { id: string; name: string; email: string; role: 'admin' | 'instructor' }
}

/** Every staff member's requests, latest dates first (same order as each
 *  person's own list). `status` omitted means all of them. */
export async function listLeaveRequestsForAdmin(
  tenantId: string,
  status?: rules.LeaveStatus,
): Promise<AdminLeaveRequest[]> {
  return db
    .select({
      row: leaveRequests,
      applicant: {
        id: staffUsers.id,
        name: staffUsers.name,
        email: staffUsers.email,
        role: staffUsers.role,
      },
    })
    .from(leaveRequests)
    .innerJoin(staffUsers, eq(staffUsers.id, leaveRequests.staffUserId))
    .where(
      and(
        eq(leaveRequests.tenantId, tenantId),
        ...(status ? [eq(leaveRequests.status, status)] : []),
      ),
    )
    .orderBy(desc(leaveRequests.startDate), desc(leaveRequests.createdAt))
}

// ── The all-staff calendar ─────────────────────────────────────────────────

/**
 * One absence on the calendar every staff member can see.
 *
 * The restricted fields live inside `detail`, which is null unless the viewer is
 * allowed all of them. Redaction is therefore structural: there is no shape in
 * which a colleague's leave type or reason can reach an instructor caller, and
 * no frontend is trusted to hide anything.
 */
export interface LeaveCalendarEntry {
  id: string
  /** Who is away — an instructor or an admin, under the same rules. */
  staff: { id: string; name: string }
  start_date: rules.PlainDate
  end_date: rules.PlainDate
  half_day: LeaveRequestRow['halfDay']
  /** Only ever `pending` or `approved` — see the query below. */
  status: rules.LeaveStatus
  /** Admins on every row; an instructor on their own rows only. */
  detail: {
    type: rules.LeaveType
    days: number
    reason: string
    decision_reason: string | null
    decided_by: string | null
    /** Whether there is a Supporting Document, never its key — as the admin queue.
     *  Reading one goes through `supportingDocumentUrl`, which checks ownership. */
    has_supporting_document: boolean
    /** This absence breaches a declared **Leave Conflict** or the study **Leave
     *  Cap** (§17). Only medical ever gets here by being filed — every other type
     *  is refused at submission — but a cap lowered or a pair declared afterwards
     *  is never retroactive, so an approved row can become breaching too, and
     *  that is equally worth seeing. Inside `detail` because it refers to a cap,
     *  so it is redacted exactly as the rest is. Always false on an admin's
     *  leave: the caps are instructor-only. */
    over_cap: boolean
  } | null
}

export interface LeaveCalendarViewer {
  staffUserId: string
  role: 'admin' | 'instructor'
  /** The studio the caller belongs to — the cap and the declared pairs are both
   *  per-tenant, so the over-cap flag has to be measured against their own. */
  tenantId: string
}

/** The caller as every leave read wants them. Assembled here, next to the type,
 *  so the leave routes don't each rebuild the same pair of fields. */
export const leaveViewer = (staff: typeof staffUsers.$inferSelect): LeaveCalendarViewer => ({
  staffUserId: staff.id,
  role: staff.role,
  // No fallback: `tenant_id` is `NOT NULL` on every table, so this is a
  // `string`. Naming a studio here would mean filing an impossible row under it
  // rather than failing.
  tenantId: staff.tenantId,
})

/**
 * Who is away between `from` and `to`, inclusive.
 *
 * Only leave that is an actual absence shows up: `COMMITTED_STATUSES` is the
 * same pending+approved pair Remaining counts and the scheduler blocks on, so
 * rejected, withdrawn, cancelled and revoked rows can never render as absences.
 */
export async function listLeaveCalendar(
  viewer: LeaveCalendarViewer,
  from: rules.PlainDate,
  to: rules.PlainDate,
): Promise<LeaveCalendarEntry[]> {
  const decider = alias(staffUsers, 'decider')
  const rows = await db
    .select({
      row: leaveRequests,
      staffName: staffUsers.name,
      staffRole: staffUsers.role,
      staffStatus: staffUsers.status,
      deciderName: decider.name,
    })
    .from(leaveRequests)
    .innerJoin(staffUsers, eq(staffUsers.id, leaveRequests.staffUserId))
    .leftJoin(decider, eq(decider.id, leaveRequests.decidedByStaffId))
    .where(
      and(
        eq(leaveRequests.tenantId, viewer.tenantId),
        inArray(leaveRequests.status, [...rules.COMMITTED_STATUSES]),
        // Overlaps the window: starts before it ends, ends after it starts.
        lte(leaveRequests.startDate, to),
        gte(leaveRequests.endDate, from),
      ),
    )
    .orderBy(asc(leaveRequests.startDate), asc(staffUsers.name))

  const seesEverything = viewer.role !== 'instructor'

  // The §17 flag. The rows above are the same pending+approved set the rules
  // count — every absence OVERLAPPING [from, to], including one that began
  // before the window opened and is still running inside it — so each entry is
  // measured against the others by the same pure peak function the refusal uses,
  // with no second query for peers, only the cap and the declared pairs. Only
  // instructors' leave is measured, or measured against: the caps protect
  // teaching cover, and an admin's absence neither uses a place nor breaches one.
  //
  // The measured window is the entry clipped to [from, to]: inside it every
  // overlapping absence is present, so the peak is exact, while outside it the
  // rows are whatever happened to also reach into view, which would flag a day
  // the calendar is not showing off an incomplete count.
  const [caps] = await db
    .select({ study: globalPolicy.studyLeaveCap })
    .from(globalPolicy)
    .where(eq(globalPolicy.tenantId, viewer.tenantId))
    .limit(1)
  // Every declared **Leave Conflict** between two ACTIVE instructors, as the map
  // the rule wants: an archived instructor's conflicts refuse nothing at
  // submission, and nor do those of one since promoted to admin, so they flag
  // nothing here either.
  const conflictA = alias(staffUsers, 'conflict_a')
  const conflictB = alias(staffUsers, 'conflict_b')
  const partners = new Map<string, string[]>()
  for (const p of await db
    .select({ a: leaveConflicts.instructorAId, b: leaveConflicts.instructorBId })
    .from(leaveConflicts)
    .innerJoin(conflictA, eq(conflictA.id, leaveConflicts.instructorAId))
    .innerJoin(conflictB, eq(conflictB.id, leaveConflicts.instructorBId))
    .where(
      and(
        eq(leaveConflicts.tenantId, viewer.tenantId),
        eq(conflictA.status, 'active'),
        eq(conflictB.status, 'active'),
        eq(conflictA.role, 'instructor'),
        eq(conflictB.role, 'instructor'),
      ),
    )) {
    partners.set(p.a, [...(partners.get(p.a) ?? []), p.b])
    partners.set(p.b, [...(partners.get(p.b) ?? []), p.a])
  }
  const timezone = await tenantTimezone(viewer.tenantId)
  const view = rules.leaveWindow(timezone, from, to)
  const peers = rows.map(({ row, staffName }) => ({
    instructorId: row.staffUserId,
    instructorName: staffName,
    type: row.type,
    ...rules.leaveWindow(timezone, row.startDate, row.endDate, row.halfDay),
  }))
  const teaching = new Set(
    rows.filter(r => r.staffRole === 'instructor' && r.staffStatus === 'active').map(r => r.row.staffUserId),
  )
  // ponytail: O(n²) over one calendar window's rows, which is a handful of
  // people's leave in a month. Bucket by day if a studio ever grows into it.
  const overCap = peers.map(self =>
    caps && teaching.has(self.instructorId)
      ? rules.leaveCapExceedance({
          type: self.type,
          conflictPartnerIds: partners.get(self.instructorId) ?? [],
          window: rules.clipWindow(self, view),
          timezone,
          // Excluded by PERSON, as the submission path excludes them — one
          // person's own overlapping rows (a backdated medical over leave that
          // has already ended) are one instructor away, not two.
          peers: peers.filter(p => p.instructorId !== self.instructorId && teaching.has(p.instructorId)),
          studyCap: caps.study,
        }) !== null
      : false,
  )

  return rows.map(({ row, staffName, deciderName }, i) => ({
    id: row.id,
    staff: { id: row.staffUserId, name: staffName },
    start_date: row.startDate,
    end_date: row.endDate,
    half_day: row.halfDay,
    status: row.status,
    detail:
      seesEverything || row.staffUserId === viewer.staffUserId
        ? {
            type: row.type,
            days: Number(row.days),
            reason: row.reason,
            decision_reason: row.decisionReason,
            decided_by: deciderName,
            has_supporting_document: row.supportingDocumentR2Key !== null,
            over_cap: overCap[i] ?? false,
          }
        : null,
  }))
}

export interface DecideLeaveInput {
  action: rules.AdminLeaveAction
  id: string
  /** The deciding admin — recorded on the row and used as the audit actor. */
  actorStaffId: string
  /** Mandatory for a rejection: it is what the applicant is told and emailed. */
  reason?: string
}

/**
 * Approve, reject or revoke — the admin's three transitions.
 *
 * Whether the transition is allowed is `rules.checkAdminLeaveDecision`'s call;
 * this only fetches the row, writes the outcome and tells the applicant. No
 * Pool is touched on any path — see the note on the rule.
 *
 * Any admin may decide any request, their own included. There is deliberately
 * no self-decision guard: a studio with one admin would otherwise have nobody
 * able to approve that admin's leave.
 */
export async function decideLeaveRequest(
  tenantId: string,
  input: DecideLeaveInput,
): Promise<LeaveRequestRow> {
  const reason = input.reason?.trim() ?? ''
  // Checked in the service, not the route, so no future caller can reject
  // without saying why.
  if (input.action === 'reject' && !reason) {
    throw new BadRequestError('reason_required', {
      message: 'A rejection needs a reason — the applicant is sent it.',
    })
  }

  const [row] = await db
    .select()
    .from(leaveRequests)
    .where(and(eq(leaveRequests.tenantId, tenantId), eq(leaveRequests.id, input.id)))
    .limit(1)
    .for('no key update')
  if (!row) throw new NotFoundError('leave_request_not_found')

  const check = rules.checkAdminLeaveDecision(input.action, row, await studioToday(tenantId))
  if (!check.ok) throw new ConflictError(check.code, { message: check.message })

  // The app's instant, as every rule that turns on "now" reads it: the decision is stamped
  // at it and the revoke email names it.
  const now = clockNow()
  const revoking = input.action === 'revoke'
  const [updated] = await db
    .update(leaveRequests)
    .set(
      // A revocation reverses a decision; it does not replace it. Overwriting
      // the decision columns would erase who approved the leave and when, which
      // is the half of the story a reversal makes MORE worth keeping. Who
      // revoked it is in the audit log, which already records every leave
      // transition (middleware/audit.ts) — so no column, and no migration.
      revoking
        ? { status: check.status, updatedAt: now }
        : {
            status: check.status,
            decisionReason: reason || null,
            decidedByStaffId: input.actorStaffId,
            decidedAt: now,
            updatedAt: now,
          },
    )
    .where(and(eq(leaveRequests.tenantId, tenantId), eq(leaveRequests.id, input.id)))
    .returning()
  if (!updated) throw new NotFoundError('leave_request_not_found')
  if (updated.status === 'rejected') await carryReturnedDays(tenantId, updated)

  // All three transitions are told to the applicant. A silent revocation is the
  // one way this feature can leave someone expecting a day off that no longer
  // exists, so it names who took it back and when. An admin deciding their own
  // request already knows, and is not emailed about it.
  if (updated.staffUserId !== input.actorStaffId) {
    // The same person gets an Update in the bell, written in this transaction so
    // it exists exactly when the decision does.
    await recordUpdate(tenantId, 'leave_decided', [updated.staffUserId], {
      leaveRequestId: updated.id,
      outcome: updated.status === 'approved' ? 'approved' : updated.status === 'revoked' ? 'revoked' : 'rejected',
      leaveType: updated.type,
      range: formatDates(updated),
      reason: reason || null,
      actorName: await staffName(tenantId, input.actorStaffId, 'An admin'),
    })
    const revokedBy = revoking ? { staffId: input.actorStaffId, at: now } : undefined
    afterCommit(() => emailApplicantOfDecision(tenantId, updated, reason, revokedBy))
  }
  return updated
}

// ── Notifications ──────────────────────────────────────────────────────────

const HALF_DAY_LABEL: Record<LeaveRequestRow['halfDay'], string> = {
  none: '',
  morning: ' (morning)',
  afternoon: ' (afternoon)',
}

/** A half day says which half, so an admin isn't approving a day they think is whole. */
const formatDates = (r: LeaveRequestRow) =>
  (r.startDate === r.endDate
    ? rules.formatLeaveDate(r.startDate)
    : `${rules.formatLeaveDate(r.startDate)} – ${rules.formatLeaveDate(r.endDate)}`) + HALF_DAY_LABEL[r.halfDay]

async function staffName(tenantId: string, staffUserId: string, fallback: string): Promise<string> {
  const [staff] = await db
    .select({ name: staffUsers.name })
    .from(staffUsers)
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, staffUserId)))
    .limit(1)
  return staff?.name ?? fallback
}

/** `capWarning` is the §17 line: empty unless this request breaches a declared
 *  **Leave Conflict** or the study **Leave Cap**, which only an instructor's
 *  medical leave ever does — everything else was refused at submission.
 *
 *  Every active admin but the applicant: an admin who files leave is not told
 *  they filed it. The template's `instructor_name` is the applicant's name,
 *  whichever role they hold — the variable is named for the copy that shipped. */
async function emailAdminsOfSubmission(
  tenantId: string,
  row: LeaveRequestRow,
  capWarning: string,
  held: readonly HeldSession[],
): Promise<void> {
  const toCover = async () => {
    const when = emailWhen(await tenantTimezone(tenantId))
    return held.map(s => `${s.title}, ${when.format(s.startsAt)}`).join('; ')
  }
  await emailEveryAdmin(
    tenantId,
    'leave_request_submitted',
    async () => ({
      instructor_name: await staffName(tenantId, row.staffUserId, 'A staff member'),
      leave_type: row.type,
      dates: formatDates(row),
      // For the subject: "18–20 Aug", with the year only when it is another one.
      short_dates:
        formatDateRange(row.startDate, row.endDate, (await studioToday(tenantId)).slice(0, 4)) + HALF_DAY_LABEL[row.halfDay],
      days: String(Number(row.days)),
      reason: row.reason,
      cap_warning: capWarning,
      to_cover: await toCover(),
    }),
    { leaveRequestId: row.id },
    { exceptStaffId: row.staffUserId },
  )
}

/** Approved, rejected or revoked — one recipient, one shape. `revokedBy` is set
 *  on a revocation only. It names the time as well as the day: someone may lose
 *  and refile leave inside one afternoon. */
async function emailApplicantOfDecision(
  tenantId: string,
  row: LeaveRequestRow,
  reason: string,
  revokedBy?: { staffId: string; at: Date },
): Promise<void> {
  try {
    const [staff] = await db
      .select({ id: staffUsers.id, name: staffUsers.name, email: staffUsers.email, role: staffUsers.role })
      .from(staffUsers)
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, row.staffUserId)))
      .limit(1)
    if (!staff) return
    // Where each role keeps its own leave: an admin's `/admin/leave` is the queue.
    const leavePage = staff.role === 'admin' ? '/admin/my-leave' : '/instructor/leave'

    await sendTemplatedEmail({
      tenantId,
      slug:
        row.status === 'approved'
          ? 'leave_approved'
          : row.status === 'revoked'
            ? 'leave_revoked'
            : 'leave_rejected',
      recipient: { email: staff.email, userId: staff.id, userKind: 'staff' },
      variables: {
        instructor_name: staff.name,
        leave_type: row.type,
        dates: formatDates(row),
        days: String(Number(row.days)),
        reason,
        leave_url: `${await requireTenantUrl('portal', tenantId)}${leavePage}`,
        ...(revokedBy
          ? {
              revoked_by: await staffName(tenantId, revokedBy.staffId, 'An admin'),
              revoked_at: emailWhen(await tenantTimezone(tenantId)).format(revokedBy.at),
            }
          : {}),
      },
    })
  } catch (err) {
    reportError(err, 'leave decision: applicant notification failed', { leaveRequestId: row.id })
  }
}
