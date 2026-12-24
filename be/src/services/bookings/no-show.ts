/**
 * Mark a confirmed booking as a no-show. Per spec §4: a no-show is a hardcoded full
 * forfeit (credit/session is NOT returned) and does NOT count toward the cancellation cap
 * — so we write no `cancellations` row, only flip the booking state.
 *
 * Guarded by the session start time (mirrors markAttendance): a no-show can only be
 * recorded once the session has started, so an admin can't forfeit a member's credit on
 * a class/PT that hasn't happened yet.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { now as clockNow } from '../../lib/clock'
import { bookings } from '../../db/schema/bookings'
import { classes, ptSessions } from '../../db/schema/schedule'
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { recordMovement } from '../packages/ledger'

export interface MarkNoShowInput {
  bookingId: string
  actorStaffId: string
}

export async function markNoShow(tenantId: string, input: MarkNoShowInput): Promise<void> {
  await db.transaction(async tx => {
    const [bk] = await tx
      .select({
        id: bookings.id,
        clientId: bookings.clientId,
        clientPackageId: bookings.clientPackageId,
        used: bookings.creditsOrSessionsUsed,
        state: bookings.state,
        checkInState: bookings.checkInState,
        kind: bookings.kind,
        classId: bookings.classId,
        ptSessionId: bookings.ptSessionId,
      })
      .from(bookings)
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, input.bookingId)))
      .for('update')
      .limit(1)
    if (!bk) throw new NotFoundError('booking_not_found')
    if (bk.state !== 'confirmed') throw new ConflictError('not_confirmed')
    if (bk.kind === 'workshop') throw new BadRequestError('workshop_no_show_unsupported')
    // Attendance keeps state='confirmed', so the check above would let a member
    // who was checked in be marked absent too, their check-in left standing
    // beside the no-show. Untick the roster first if the check-in was the
    // mistake: the same rule a cancel of an attended booking keeps (cancel.ts).
    if (bk.checkInState === 'attended') throw new ConflictError('booking_attended')

    // A no-show is only meaningful once the session has actually started.
    let startsAt: Date
    if (bk.kind === 'class') {
      const [cls] = await tx
        .select({ startsAt: classes.startsAt })
        .from(classes)
        .where(and(eq(classes.tenantId, tenantId), eq(classes.id, bk.classId!)))
        .limit(1)
      if (!cls) throw new NotFoundError('class_not_found')
      startsAt = cls.startsAt
    } else {
      const [pt] = await tx
        .select({ startsAt: ptSessions.startsAt })
        .from(ptSessions)
        .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, bk.ptSessionId!)))
        .limit(1)
      if (!pt) throw new NotFoundError('pt_session_not_found')
      startsAt = pt.startsAt
    }
    if (clockNow() < startsAt) throw new AppError(422, 'session_not_started')

    await tx
      .update(bookings)
      .set({ state: 'no_show', checkInState: 'no_show', refundOutcome: 'forfeited' })
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bk.id)))

    // The credit stays spent; the history says so, against the booking.
    if (bk.clientPackageId && (bk.used ?? 0) > 0) {
      await recordMovement(tx, {
        tenantId,
        clientId: bk.clientId,
        clientPackageId: bk.clientPackageId,
        cause: 'no_show',
        bookingId: bk.id,
        actor: 'staff',
        actedByStaffId: input.actorStaffId,
      })
    }
  })
}
