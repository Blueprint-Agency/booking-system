/**
 * A cancelled class booking changed back by staff (`./change-status.ts`): to
 * Booked, Attended or a No-show, which takes a place again, or from Cancelled to
 * a Late cancel, which does not. It is the same booking throughout, so its code,
 * its QR and its history are the ones the member has.
 *
 * What becomes of the credit was decided by `statusOptions` with the class, the
 * booking, the member's time and the package all held, and is carried out here:
 * one that went back is taken again through the ledger, and the booking then
 * says what it spends now. Where none could be taken that is nothing, so no
 * later cancel returns a credit nobody took.
 */
import { and, eq } from 'drizzle-orm'
import { bookings, cancellations, checkIns, scanRefusals } from '../../db/schema/bookings'
import { clientPackages } from '../../db/schema/packages'
import { ConflictError } from '../../shared/errors'
import { activatePackage } from '../packages/activation'
import { debitCredits, keepCredit, recordMovement } from '../packages/ledger'
import { effectiveExpiry } from '../packages/validity'
import type { Tx } from '../schedule/roster'
import { settleWaitingOnBooking } from '../waitlist/line'
import type { CheckInSource } from './check-in'
import { countSeats, seatFor, type SeatCapacities } from './seats'
import type { StatusChoice } from './status'
import { byStaff, recordStatusChange, rememberCancellation } from './status-history'

interface Booking {
  clientId: string
  clientPackageId: string | null
}

interface Change {
  bookingId: string
  staffId: string
  source: CheckInSource
  now: Date
}

/** Takes the credit again where the choice says so, and answers with what the booking spends from now on. */
async function spendAgain(tx: Tx, tenantId: string, b: Booking, choice: StatusChoice, by: Change): Promise<number> {
  if (choice.startsPackage) {
    const [pkg] = await tx
      .select({
        kind: clientPackages.kind,
        expiresAt: clientPackages.expiresAt,
        durationMonths: clientPackages.durationMonths,
        validityDays: clientPackages.validityDays,
      })
      .from(clientPackages)
      .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, b.clientPackageId!)))
      .limit(1)
    const until = pkg && effectiveExpiry(pkg, by.now)
    if (until) await activatePackage(tx, tenantId, b.clientPackageId!, until)
  }
  if (choice.credit === 'taken') {
    await debitCredits(tx, {
      tenantId,
      clientId: b.clientId,
      clientPackageId: b.clientPackageId!,
      amount: choice.credits,
      reason: 'booking_brought_back_debit',
      cause: 'booked',
      bookingId: by.bookingId,
      actor: 'staff',
      actedByStaffId: by.staffId,
      // Whether it is on hold was read with the package held.
      refundRead: true,
    })
  }
  return choice.credits
}

/**
 * The booking holds a place again, marked as chosen. Its `cancellations` row
 * goes: the member's late cancels, their Cancellation Cap and every list of
 * cancelled bookings read that row, and none of them may count a booking that
 * stands. Who cancelled it, and when, stays in the Status history.
 */
export async function bringBack(
  tx: Tx,
  tenantId: string,
  b: Booking & { classId: string; capacities: SeatCapacities; started: boolean },
  choice: StatusChoice,
  by: Change & { overbook: boolean },
): Promise<void> {
  const { bookingId, staffId, now } = by
  const seat = seatFor(await countSeats(tx, tenantId, b.classId), b.capacities, by.source, by.overbook)
  if (!seat.ok) throw new ConflictError('class_full')

  // Before the cancellation goes, and the booking changes: see status-history.ts.
  await rememberCancellation(tx, tenantId, bookingId)
  await recordStatusChange(tx, tenantId, [bookingId], choice.to, byStaff(staffId))
  const spent = await spendAgain(tx, tenantId, b, choice, by)

  await tx.delete(cancellations).where(and(eq(cancellations.tenantId, tenantId), eq(cancellations.bookingId, bookingId)))
  // The desk may have turned the member's QR away as cancelled.
  await tx.delete(scanRefusals).where(and(eq(scanRefusals.tenantId, tenantId), eq(scanRefusals.bookingId, bookingId)))
  await tx.delete(checkIns).where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.bookingId, bookingId)))
  if (choice.to === 'attended') {
    await tx.insert(checkIns).values({ tenantId, bookingId, checkedInByStaffId: staffId, method: 'manual' })
  }
  const missed = choice.to === 'no_show'
  await tx
    .update(bookings)
    .set({
      state: missed ? 'no_show' : 'confirmed',
      checkInState: missed ? 'no_show' : choice.to === 'attended' ? 'attended' : 'pending',
      refundOutcome: missed ? 'forfeited' : 'n_a',
      creditsOrSessionsUsed: spent,
      cancelledAt: null,
      seat: seat.seat,
    })
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
  if (missed && spent > 0 && b.clientPackageId) {
    await recordMovement(tx, {
      tenantId,
      clientId: b.clientId,
      clientPackageId: b.clientPackageId,
      cause: 'no_show',
      bookingId,
      actor: 'staff',
      actedByStaffId: staffId,
    })
  }

  // They may have joined the class's line since: a place in it is spent, as on
  // any booking. A class that has started is past its line.
  if (!b.started) await settleWaitingOnBooking(tx, tenantId, { classId: b.classId, clientId: b.clientId, by: staffId, now })
}

/**
 * A Cancelled booking becomes a Late cancel: the credit its cancel returned is
 * taken again and kept. Who cancelled it, when, and whether it counts toward the
 * member's cap stand, as they do the other way (`returnLateCancelCredit`).
 */
export async function recordAsLateCancel(
  tx: Tx,
  tenantId: string,
  b: Booking,
  choice: StatusChoice,
  by: Change,
): Promise<void> {
  const { bookingId, staffId, source, now } = by
  await recordStatusChange(tx, tenantId, [bookingId], 'late_cancel', byStaff(staffId))
  const spent = await spendAgain(tx, tenantId, b, choice, by)
  const kept =
    spent > 0 &&
    (await keepCredit(tx, {
      tenantId,
      clientId: b.clientId,
      clientPackageId: b.clientPackageId!,
      bookingId,
      actor: 'staff',
      actedByStaffId: staffId,
    }))
  const [booking] = await tx
    .update(bookings)
    .set({ refundOutcome: kept ? 'forfeited' : 'n_a', creditsOrSessionsUsed: spent })
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .returning({ cancelledAt: bookings.cancelledAt })
  const recorded = await tx
    .update(cancellations)
    .set({ lateCancel: true, refundFired: false })
    .where(and(eq(cancellations.tenantId, tenantId), eq(cancellations.bookingId, bookingId)))
    .returning({ id: cancellations.id })
  // An imported one may have no record of its cancel, and the record is what
  // says it is late where no credit was kept.
  if (recorded.length === 0) {
    await tx.insert(cancellations).values({
      tenantId,
      bookingId,
      clientId: b.clientId,
      kind: 'class',
      source,
      cancelledByStaffId: staffId,
      wasWithinWindow: false,
      wasWithinCap: true,
      refundFired: false,
      lateCancel: true,
      cancelledAt: booking!.cancelledAt ?? now,
    })
  }
}
