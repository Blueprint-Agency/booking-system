/**
 * A booking's **Status** (be/CONTEXT.md § Booking status): the one word the
 * attendance table shows for a class or private session booking, and what staff
 * may change it to now. Every page reads both from here, and the portal only
 * words them, so a change offered on one page is offered on all and the same
 * rules refuse it (`./change-status.ts`).
 *
 * The status is never stored on the booking. It is read from what the booking
 * already holds:
 *
 *   - `booked`      — held, and nobody has marked it;
 *   - `attended`    — marked attended;
 *   - `no_show`     — marked a No-show, the credit forfeited;
 *   - `late_cancel` — a class booking cancelled with the credit kept: the
 *     member's Late cancel or over-cap cancel, a Staff cancel's Keep credit, and
 *     a late cancel that had no credit to keep (an Unlimited Plan);
 *   - `cancelled`   — cancelled any other way, the credit returned or none spent.
 *
 * A private session has no Late cancel, so a cancelled one is `cancelled`
 * whatever became of its session.
 */
import { sql } from 'drizzle-orm'
import type { BookingSource, BookingStatus } from '../../db/enums'
import { packageEndedBy } from './refund-outcome'

export type { BookingStatus }

/**
 * Whether a cancelled booking stands as a Late cancel. `b` and `x` are the names
 * `bookings` and a left-joined `cancellations` go by in the query, never user
 * input. A row written before `cancellations.late_cancel` existed is read from
 * its outcome, as is an imported booking with no cancellations row at all.
 */
export const lateCancelSql = (b: string, x: string) => {
  const [bk, rec] = [sql.raw(b), sql.raw(x)]
  return sql<boolean>`(${bk}.kind = 'class' and ${bk}.state = 'cancelled' and coalesce(
    ${rec}.late_cancel,
    ${bk}.refund_outcome = 'forfeited'
      or (${rec}.source = 'client' and not ${rec}.was_within_window and ${bk}.class_moved_at is null),
    false
  ))`
}

/** The booking's status, read in the query that reads the booking. `b` and `x` as in `lateCancelSql`. */
export const bookingStatusSql = (b: string, x: string) => {
  const bk = sql.raw(b)
  return sql<BookingStatus>`(case
    when ${lateCancelSql(b, x)} then 'late_cancel'
    when ${bk}.state = 'cancelled' then 'cancelled'
    when ${bk}.state = 'no_show' or ${bk}.check_in_state = 'no_show' then 'no_show'
    when ${bk}.check_in_state = 'attended' then 'attended'
    else 'booked'
  end)`
}

/**
 * What a cancelled booking that now spends nothing was last charged by the
 * package it names, from the credit ledger; 0 on any other. A booking brought
 * back with no credit to take (its package was empty, say) spends nothing from
 * then on, so cancelling it again returns nothing. Its price is still owed the
 * next time it is brought back, by when the package may be able to pay.
 */
export const creditsBeforeSql = (b: string) => {
  const bk = sql.raw(b)
  return sql<number>`(case
    when ${bk}.state = 'cancelled' and coalesce(${bk}.credits_or_sessions_used, 0) = 0 then coalesce((
      select -m.delta from credit_movements m
      where m.tenant_id = ${bk}.tenant_id and m.booking_id = ${bk}.id
        and m.client_package_id = ${bk}.client_package_id and m.cause = 'booked'
      order by m.created_at desc limit 1), 0)
    else 0
  end)`
}

/**
 * Whether ClassPass itself cancelled this booking: its email did, or arrived
 * after staff had already taken the booking off the class. `b` and `x` as in
 * `lateCancelSql`.
 */
export const cancelledOnClassPassSql = (b: string, x: string) => {
  const [bk, rec] = [sql.raw(b), sql.raw(x)]
  return sql<boolean>`(${bk}.source = 'classpass' and ${bk}.state = 'cancelled' and (
    coalesce(${rec}.source = 'classpass', false)
    or exists (
      select 1 from classpass_inbound_emails e
      where e.tenant_id = ${bk}.tenant_id and e.booking_id = ${bk}.id
        and e.kind = 'cancellation' and e.received_at >= ${bk}.cancelled_at
    )
  ))`
}

/** Another booking the member holds on the same class, whatever its mark. */
export interface OtherBooking {
  id: string
  code: string
  status: BookingStatus
}

/** What the rules read. Facts only: nothing here is a decision. */
export interface StatusFacts {
  status: BookingStatus
  kind: 'class' | 'pt'
  source: BookingSource
  /** The class or session has not been cancelled. */
  sessionActive: boolean
  startsAt: Date
  /** When attendance opens (`./check-in-window.ts`): Attended is asked about before it. */
  attendanceOpensAt: Date
  /** Credits or sessions the booking spent: 0 on an Unlimited Plan, a ClassPass booking or a 2-on-1 partner. */
  creditsUsed: number
  /** Its cancel put them back on the package (`refund_outcome` `credit_returned`). */
  creditReturned: boolean
  /** `creditsBeforeSql`. */
  creditsBefore: number
  /** The package that paid, as it stands now; null when none did. */
  package: {
    voided: boolean
    /** Null while Dormant. */
    expiresAt: Date | null
    /** Null on an Unlimited Plan, which has no count. */
    remaining: number | null
    /** Being refunded, or its payment disputed: it pays for nothing new. */
    onHold: boolean
  } | null
  /** `cancelledOnClassPassSql`. */
  cancelledOnClassPass: boolean
  /** The studio has blocked the member (`services/clients/blocked.ts`). */
  memberBlocked: boolean
  /** The class has no free place, Online or Buffer. */
  classFull: boolean
  /** On a cancelled booking: the one the member has on the class now. */
  otherBooking: OtherBooking | null
}

/** What a change does with what the booking spent. */
export type CreditEffect =
  /** It stays spent, as it is now. */
  | 'kept'
  /** It goes back to the package that paid. */
  | 'returned'
  /** It had gone back, and is taken from that package again. */
  | 'taken'
  /** Nothing moves and nothing is spent. */
  | 'none'

/** Why a credit that would be taken or returned can't be. The change is made without it. */
export type NoCreditReason = 'no_package' | 'package_refunded' | 'package_ended' | 'package_empty' | 'package_on_hold'

export interface StatusChoice {
  to: BookingStatus
  credit: CreditEffect
  /** How many credits or sessions `credit` is about. */
  credits: number
  /** With `credit` `none`: why nothing moves, where something would have. Null where nothing was ever spent. */
  noCredit: NoCreditReason | null
  /** Taking the credit, or an Unlimited Plan's booking, starts a Dormant package's clock. */
  startsPackage: boolean
  /** The place is given up, and offered to the Waitlist as any cancel offers it. */
  freesPlace: boolean
  /** A place on the class is taken again. */
  takesPlace: boolean
  /** ... and there is none free: an Admin goes over, an Instructor asks one to. */
  full: boolean
  /** ... and the member already has this one, so a second is never made. */
  other: OtherBooking | null
  /** ... and the member is blocked, before the class starts: they are unblocked first. */
  blocked: boolean
  /** The credit goes back to a package already over, where it can't be used. */
  packageEnded: boolean
  /** Attended before attendance opens, or a No-show before the class starts. */
  early: boolean
  /** Asked about before it is saved. */
  confirm: boolean
}

const LIVE = ['booked', 'attended', 'no_show'] as const
/** Booked, Attended or a No-show: the booking holds its place. */
export const isLive = (s: BookingStatus): boolean => s !== 'late_cancel' && s !== 'cancelled'

type Spend = Pick<StatusChoice, 'credit' | 'credits' | 'noCredit' | 'startsPackage' | 'packageEnded'>
const nothingMoves = (noCredit: NoCreditReason | null = null): Spend => ({
  credit: 'none',
  credits: 0,
  noCredit,
  startsPackage: false,
  packageEnded: false,
})

/** What the booking spent stays spent. */
const keeps = (b: StatusFacts): Spend =>
  b.creditsUsed > 0 ? { ...nothingMoves(), credit: 'kept', credits: b.creditsUsed } : nothingMoves()

/** What the booking spent goes back, to a package already over too. Never to one refunded, or to none. */
function givesBack(b: StatusFacts, now: Date): Spend {
  if (b.creditsUsed === 0) return nothingMoves()
  if (!b.package) return nothingMoves('no_package')
  if (b.package.voided) return nothingMoves('package_refunded')
  return {
    ...nothingMoves(),
    credit: 'returned',
    credits: b.creditsUsed,
    packageEnded: packageEndedBy(b.package.expiresAt, now),
  }
}

/**
 * What a cancelled booking that spends nothing now spends once more: the credit
 * its cancel returned, off the same package, when that package can pay. One that
 * can't takes nothing and says why. A credit that never went back is not taken
 * twice.
 *
 * A package that has ended since still pays when it covered the class: it is the
 * credit this booking gave back. An Unlimited Plan spends none, but one that is
 * over pays for nothing, and staff are told.
 */
function takesAgain(b: StatusFacts, now: Date): Spend {
  const pkg = b.package
  const startsPackage = pkg !== null && pkg.expiresAt === null
  const due = b.creditsUsed || b.creditsBefore
  const unlimited = pkg !== null && pkg.remaining === null
  if (due === 0 && !unlimited) return nothingMoves()
  if (!pkg) return nothingMoves('no_package')
  if (pkg.voided) return nothingMoves('package_refunded')
  if (!unlimited && b.creditsUsed > 0 && !b.creditReturned) return keeps(b)
  const coveredClass = !unlimited && pkg.expiresAt !== null && pkg.expiresAt >= b.startsAt
  if (packageEndedBy(pkg.expiresAt, now) && !coveredClass) return nothingMoves('package_ended')
  if (pkg.onHold) return nothingMoves('package_on_hold')
  if (unlimited) return { ...nothingMoves(), startsPackage }
  if ((pkg.remaining ?? 0) < due) return nothingMoves('package_empty')
  return { ...nothingMoves(), credit: 'taken', credits: due, startsPackage }
}

/**
 * What a booking's status may be changed to, in the order the table lists them:
 * any of the five, at any time (the studio owner's rule, January 2027). What
 * each does:
 *
 *   - between **Booked**, **Attended** and **No-show** nothing moves;
 *   - **Late cancel** and **Cancelled** are a Staff cancel, keeping the credit or
 *     returning it, and the place is freed;
 *   - a Late cancel made Cancelled returns its credit;
 *   - a Cancelled booking or a Late cancel made Booked, Attended or a No-show is
 *     **brought back**: it takes a place again, and a credit that went back is
 *     taken again. So is one that is made a Late cancel instead.
 *
 * What is never offered: anything but attendance where the reader may not cancel
 * (`mayCancel`, off for a private session); a cancel of a private session, done
 * on its own page; a Late cancel on a ClassPass booking, which spent no credit
 * here; bringing back one ClassPass itself cancelled; and any change on a
 * cancelled class, but for returning a Late cancel's credit. Bringing back a
 * blocked member's booking is offered with its reason, and refused, until the
 * class starts: from then on it is a record being put right.
 */
export function statusOptions(b: StatusFacts, opts: { now: Date; mayCancel: boolean }): StatusChoice[] {
  const { now } = opts
  const mayCancel = opts.mayCancel && b.kind === 'class'
  const isEarly = (to: BookingStatus) =>
    (to === 'attended' && now < b.attendanceOpensAt) || (to === 'no_show' && now < b.startsAt)
  const choice = (to: BookingStatus, over: Partial<StatusChoice>): StatusChoice => ({
    to,
    ...nothingMoves(),
    freesPlace: false,
    takesPlace: false,
    full: false,
    other: null,
    blocked: false,
    early: isEarly(to),
    confirm: false,
    ...over,
  })

  if (!isLive(b.status)) {
    if (!mayCancel) return []
    const late = b.status === 'late_cancel'
    const choices: StatusChoice[] = []
    if (b.sessionActive && !b.cancelledOnClassPass) {
      // A Late cancel that kept its credit has paid; one let off its credit has not.
      const spend = late && b.creditsUsed > 0 ? keeps(b) : takesAgain(b, now)
      const blocked = b.memberBlocked && now < b.startsAt
      const place = { takesPlace: true, full: b.classFull, other: b.otherBooking, blocked, confirm: true }
      for (const to of LIVE) choices.push(choice(to, { ...spend, ...place }))
      if (!late && b.source !== 'classpass') choices.push(choice('late_cancel', { ...spend, confirm: true }))
    }
    if (late) choices.push(choice('cancelled', { ...givesBack(b, now), confirm: true }))
    return choices
  }

  // The class went with its bookings; one marked before it did stands as it is.
  if (!b.sessionActive) return []
  const choices = LIVE.filter(to => to !== b.status).map(to =>
    choice(to, { ...keeps(b), confirm: to === 'no_show' || isEarly(to) }),
  )
  if (mayCancel) {
    if (b.source !== 'classpass') choices.push(choice('late_cancel', { ...keeps(b), freesPlace: true, confirm: true }))
    choices.push(choice('cancelled', { ...givesBack(b, now), freesPlace: true, confirm: true }))
  }
  return choices
}

/**
 * The choices a portal bundle from before a booking could be brought back can
 * word: a tab still open on it asks the wrong question about any other. It asks
 * nothing before Attended, so it is not told to.
 */
export function choicesForOlderPortal(status: BookingStatus, choices: readonly StatusChoice[]): StatusChoice[] {
  if (status === 'cancelled') return []
  return choices
    .filter(c => !c.takesPlace && !(status === 'late_cancel' && c.noCredit))
    .map(c => (c.to === 'attended' ? { ...c, confirm: false } : c))
}
