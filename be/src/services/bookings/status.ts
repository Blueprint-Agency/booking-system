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

/** What the rules read. Facts only: nothing here is a decision. */
export interface StatusFacts {
  status: BookingStatus
  kind: 'class' | 'pt'
  source: BookingSource
  /** The class or session has not been cancelled. */
  sessionActive: boolean
  startsAt: Date
  /** When attendance opens (`./check-in-window.ts`). */
  attendanceOpensAt: Date
  /** Credits or sessions the booking spent: 0 on an Unlimited Plan, a ClassPass booking or a 2-on-1 partner. */
  creditsUsed: number
  /** The package that paid, as it stands now; null when none did. */
  package: { voided: boolean; expiresAt: Date | null } | null
}

/** What a change does with what the booking spent. */
export type CreditEffect =
  /** It stays spent, as it is now. */
  | 'kept'
  /** It goes back to the package that paid. */
  | 'returned'
  /** Nothing was spent, so there is nothing to keep or return. */
  | 'none'

export interface StatusChoice {
  to: BookingStatus
  credit: CreditEffect
  /** How many credits or sessions `credit` is about. */
  credits: number
  /** The place is given up, and offered to the Waitlist as any cancel offers it. */
  freesPlace: boolean
  /** The credit goes back to a package already over, where it can't be used. */
  packageEnded: boolean
  /** Asked about before it is saved. */
  confirm: boolean
}

/** Why a change staff would look for is not offered now. */
export type BlockedReason = 'attendance_not_open' | 'no_package' | 'package_refunded' | 'package_ended'

export interface BlockedChoice {
  to: BookingStatus
  reason: BlockedReason
  /** When attendance opens, or when the package ended. */
  at: Date | null
}

export interface StatusOptions {
  /** What staff may change it to now, in the order the table lists them. */
  choices: StatusChoice[]
  blocked: BlockedChoice[]
}

/**
 * Why the credit a Late cancel kept can't go back to its package now, or null
 * when it can: no package is recorded, its purchase was refunded, or it is over.
 * A credit put on an ended package could never be used, so the member is not
 * told it came back; extending the package first makes it returnable. A booking
 * that spent nothing has nothing to return, so nothing stops it.
 */
export function creditReturnRefusal(
  b: Pick<StatusFacts, 'creditsUsed' | 'package'>,
  now: Date,
): { reason: Exclude<BlockedReason, 'attendance_not_open'>; at: Date | null } | null {
  if (b.creditsUsed === 0) return null
  if (!b.package) return { reason: 'no_package', at: null }
  if (b.package.voided) return { reason: 'package_refunded', at: null }
  if (packageEndedBy(b.package.expiresAt, now)) return { reason: 'package_ended', at: b.package.expiresAt }
  return null
}

/**
 * What a booking's status may be changed to now.
 *
 *   - **Attended** opens with the Check-in Window and has no later limit.
 *   - **No-show** waits for the start. The credit stays used.
 *   - **Booked** takes a mark back, at any time, and moves no credit.
 *   - **Late cancel** and **Cancelled** are a Staff cancel, keeping the credit or
 *     returning it: classes only, and only for staff who may cancel. A private
 *     session is cancelled from its own page, and a ClassPass booking spent no
 *     credit here to keep, so it is never a Late cancel.
 *   - A Late cancel can become Cancelled, its credit returned, and nothing else.
 *     A Cancelled booking can't change: Add member books them again.
 *
 * `mayCancel` is the Manage rosters permission, which an Admin always has.
 */
export function statusOptions(b: StatusFacts, opts: { now: Date; mayCancel: boolean }): StatusOptions {
  const { now, mayCancel } = opts
  const spent = b.creditsUsed > 0
  const kept: CreditEffect = spent ? 'kept' : 'none'
  const choice = (to: BookingStatus, over: Partial<StatusChoice> = {}): StatusChoice => ({
    to,
    credit: kept,
    credits: b.creditsUsed,
    freesPlace: false,
    packageEnded: false,
    confirm: false,
    ...over,
  })
  const returned = {
    credit: spent && b.package && !b.package.voided ? 'returned' : 'none',
    packageEnded: spent && !!b.package && !b.package.voided && packageEndedBy(b.package.expiresAt, now),
    confirm: true,
  } as const

  if (b.status === 'cancelled') return { choices: [], blocked: [] }
  if (b.status === 'late_cancel') {
    if (!mayCancel || b.kind !== 'class') return { choices: [], blocked: [] }
    const refusal = creditReturnRefusal(b, now)
    return refusal
      ? { choices: [], blocked: [{ to: 'cancelled', ...refusal }] }
      : { choices: [choice('cancelled', returned)], blocked: [] }
  }

  // The class went with its bookings; one marked before it did stands as it is.
  if (!b.sessionActive) return { choices: [], blocked: [] }

  const choices: StatusChoice[] = []
  const blocked: BlockedChoice[] = []
  if (b.status !== 'booked') choices.push(choice('booked'))
  if (b.status !== 'attended') {
    if (now >= b.attendanceOpensAt) choices.push(choice('attended'))
    else blocked.push({ to: 'attended', reason: 'attendance_not_open', at: b.attendanceOpensAt })
  }
  if (b.status !== 'no_show' && now >= b.startsAt) choices.push(choice('no_show', { confirm: true }))
  if (mayCancel && b.kind === 'class') {
    if (b.source !== 'classpass') choices.push(choice('late_cancel', { freesPlace: true, confirm: true }))
    choices.push(choice('cancelled', { ...returned, freesPlace: true }))
  }
  return { choices, blocked }
}
