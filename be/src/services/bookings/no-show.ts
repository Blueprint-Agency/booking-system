/**
 * Mark a confirmed booking as a no-show. Per spec §4: a no-show is a hardcoded full
 * forfeit (credit/session is NOT returned) and does NOT count toward the cancellation cap
 * — so we write no `cancellations` row, only flip the booking state.
 *
 * From the attendance table staff may mark one at any time, having been asked first
 * (`./change-status.ts`). The older route asks nothing and is still held to the session's
 * start, so it can't forfeit a member's credit on a class/PT that hasn't happened yet.
 *
 * An Admin marks any class or private session; an Instructor only the ones they
 * lead, as they check in (`check-in.ts`).
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { now as clockNow } from '../../lib/clock'
import { bookings, checkIns } from '../../db/schema/bookings'
import { classes, ptSessions } from '../../db/schema/schedule'
import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { recordMovement } from '../packages/ledger'
import { assertMayWorkClass } from '../waitlist/staff'
import type { CheckInSource } from './check-in'
import { byStaff, recordStatusChange } from './status-history'

export interface MarkNoShowInput {
  bookingId: string
  actorStaffId: string
  /** Who is acting. Defaults to `admin`, as `markAttendance` does. */
  source?: CheckInSource
  /**
   * Staff changed an Attended booking straight to No-show (`./change-status.ts`),
   * and were asked first: the attended mark is taken back in the same step. Left
   * out, an attended booking is refused.
   */
  undoMark?: boolean
  /**
   * Staff chose No-show on the attendance table, which takes it at any time
   * (`./change-status.ts`). Left out, one waits for the start.
   */
  anyTime?: boolean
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

    // The session is read, and the actor judged, before anything about the
    // booking is said: an instructor learns nothing of one that is not theirs.
    let startsAt: Date | null = null
    if (bk.kind === 'class') {
      const [cls] = await tx
        .select({ startsAt: classes.startsAt, mainInstructorId: classes.mainInstructorId })
        .from(classes)
        .where(and(eq(classes.tenantId, tenantId), eq(classes.id, bk.classId!)))
        .limit(1)
      if (!cls) throw new NotFoundError('class_not_found')
      assertMayWorkClass({ role: input.source ?? 'admin', staffId: input.actorStaffId }, cls)
      startsAt = cls.startsAt
    } else if (bk.kind === 'pt') {
      const [pt] = await tx
        .select({ startsAt: ptSessions.startsAt, instructorId: ptSessions.instructorId })
        .from(ptSessions)
        .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, bk.ptSessionId!)))
        .limit(1)
      if (!pt) throw new NotFoundError('pt_session_not_found')
      if (input.source === 'instructor' && pt.instructorId !== input.actorStaffId) {
        throw new ForbiddenError('not_your_session', { message: 'This private session is not one you are teaching.' })
      }
      startsAt = pt.startsAt
    } else if (input.source === 'instructor') {
      throw new ForbiddenError('not_your_session', { message: 'Workshops have no no-shows.' })
    }

    if (bk.state !== 'confirmed') throw new ConflictError('not_confirmed')
    // Only a workshop booking has no one start: it runs over days.
    if (startsAt === null) throw new BadRequestError('workshop_no_show_unsupported')
    // Attendance keeps state='confirmed', so the check above would let a member
    // who was checked in be marked absent too, their check-in left standing
    // beside the no-show. Untick the roster first if the check-in was the
    // mistake: the same rule a cancel of an attended booking keeps (cancel.ts).
    if (bk.checkInState === 'attended' && !input.undoMark) throw new ConflictError('booking_attended')

    // The older route asks nothing, so there a no-show waits for the start.
    if (!input.anyTime && clockNow() < startsAt) throw new AppError(422, 'session_not_started')

    await recordStatusChange(tx, tenantId, [bk.id], 'no_show', byStaff(input.actorStaffId))
    if (input.undoMark) {
      await tx.delete(checkIns).where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.bookingId, bk.id)))
    }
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
