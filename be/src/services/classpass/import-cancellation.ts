import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { bookings, classes, waitlistEntries } from '../../db/schema'
import type { ClassPassEmailOutcome } from '../../db/enums'
import { AppError } from '../../shared/errors'
import { now as clockNow } from '../../lib/clock'
import { lockClass } from '../bookings/book'
import { cancelBooking } from '../bookings/cancel'
import { windowMinutes } from '../bookings/check-in'
import { markedEarly } from '../bookings/early-marks'
import { textPieces } from './parse'
import { closeCancelledReview, lockReviewItemsFor } from './review-items'

/**
 * Placing a ClassPass cancellation email: `ClassPass reservation
 * canceled by user` names the reservation by its key, which is the booking's
 * Reservation ID (`docs/md/research-classpass-integration.md`):
 *
 * ```
 * The following ClassPass reservation has been cancelled by the user
 * Reservation key: 76ada2434e044c31b181fa605321a07f
 * ```
 *
 * The ClassPass booking with that key here is cancelled as ClassPass's cancel
 * (`source: 'classpass'`): `n_a`, never a Late cancel or toward the Cap, and a
 * freed seat promotes the Waitlist as any cancel does. A key that is still a
 * ClassPass waiting entry in a full class's line withdraws the entry:
 * `cancelled` too. So does one whose booking email is still open in ClassPass
 * review: the item is closed, by nobody, so it is never booked later. A key
 * with none of these here (never imported, already cancelled, or a
 * cancellation that overtook its booking email) changes nothing: `noop`.
 * Runs in the caller's Tenant transaction.
 */

const KEY = /^reservation key:?\s*([0-9a-f]{32})$/i
const RESERVATION_ID = /^[0-9a-f]{32}$/i

/** The Reservation key, lower-cased; null when the email has none to read. */
export function parseClassPassCancellation(message: { html: string | null; text: string | null }): string | null {
  const pieces = textPieces(message)
  for (const [i, piece] of pieces.entries()) {
    const inline = KEY.exec(piece)
    if (inline) return inline[1]!.toLowerCase()
    // A table puts the label and its value in pieces of their own.
    const next = pieces[i + 1]
    if (/^reservation key:?$/i.test(piece) && next && RESERVATION_ID.test(next)) return next.toLowerCase()
  }
  return null
}

export type PlacedCancellation = {
  outcome: Extract<ClassPassEmailOutcome, 'cancelled' | 'noop' | 'unparsed'>
  /** The booking the key names here, cancelled now or before; null when none. */
  bookingId: string | null
  clientId: string | null
}

export async function placeClassPassCancellation(tenantId: string, reservationId: string | null): Promise<PlacedCancellation> {
  if (!reservationId) return { outcome: 'unparsed', bookingId: null, clientId: null }
  // A restore of a dismissed item for it may be booking it right now: wait for that.
  await lockReviewItemsFor(tenantId, reservationId)
  // Each look can race a promotion turning the entry into a booking, or a
  // re-run placing the review item: whichever this waited for has committed by
  // the time it finds nothing left to change, so the booking is looked up again.
  const cancelled =
    (await cancelHeld(tenantId, reservationId)) ??
    (await withdrawWaiting(tenantId, reservationId)) ??
    (await cancelHeld(tenantId, reservationId))
  if (cancelled) return cancelled
  if (await closeCancelledReview(tenantId, reservationId)) return { outcome: 'cancelled', bookingId: null, clientId: null }
  return (
    (await cancelHeld(tenantId, reservationId)) ??
    (await withdrawWaiting(tenantId, reservationId)) ?? { outcome: 'noop', bookingId: null, clientId: null }
  )
}

/**
 * Cancels the booking the reservation holds here; null when it holds none. One
 * staff marked before its class is cancelled like any other (`bookings/early-marks.ts`).
 */
async function cancelHeld(tenantId: string, reservationId: string): Promise<PlacedCancellation | null> {
  const [held] = await db
    .select({
      id: bookings.id,
      clientId: bookings.clientId,
      state: bookings.state,
      markedEarly: markedEarly(classes.startsAt, clockNow(), await windowMinutes(db, tenantId)),
    })
    .from(bookings)
    .innerJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.classpassReservationId, reservationId)))
  if (!held) return null
  const found = { bookingId: held.id, clientId: held.clientId }
  if (held.state !== 'confirmed' && !held.markedEarly) return { ...found, outcome: 'noop' }
  try {
    await cancelBooking(tenantId, { source: 'classpass', bookingId: held.id, undoMark: held.markedEarly })
  } catch (err) {
    // Cancelled since it was read (the same cancellation, forwarded twice at
    // once), or the member was marked attended: nothing for ClassPass to undo.
    if (err instanceof AppError && (err.code === 'not_cancellable' || err.code === 'booking_attended')) {
      return { ...found, outcome: 'noop' }
    }
    throw err
  }
  return { ...found, outcome: 'cancelled' }
}

/**
 * The reservation's ClassPass waiting entry still in a line, withdrawn as the
 * member leaving it would be (`withdrawn`, by the client): ClassPass says they
 * no longer want the spot. Under the class lock, as every write to a line is.
 * Null when no entry for it is waiting, or one stopped waiting (it was
 * promoted, or removed) while this waited for the lock.
 */
async function withdrawWaiting(tenantId: string, reservationId: string): Promise<PlacedCancellation | null> {
  return db.transaction(async tx => {
    const [entry] = await tx
      .select({ id: waitlistEntries.id, classId: waitlistEntries.classId, clientId: waitlistEntries.clientId })
      .from(waitlistEntries)
      .where(
        and(
          eq(waitlistEntries.tenantId, tenantId),
          eq(waitlistEntries.classpassReservationId, reservationId),
          eq(waitlistEntries.status, 'waiting'),
        ),
      )
      .limit(1)
    if (!entry) return null
    await lockClass(tx, tenantId, entry.classId)
    const left = await tx
      .update(waitlistEntries)
      .set({ status: 'withdrawn', resolvedAt: clockNow(), resolvedBy: 'client' })
      .where(
        and(
          eq(waitlistEntries.tenantId, tenantId),
          eq(waitlistEntries.id, entry.id),
          eq(waitlistEntries.status, 'waiting'),
        ),
      )
      .returning({ id: waitlistEntries.id })
    return left.length ? { outcome: 'cancelled', bookingId: null, clientId: entry.clientId } : null
  })
}
