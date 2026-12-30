import { and, eq, max } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { workshopDays, workshops } from '../../db/schema/schedule'
import { bookings } from '../../db/schema/bookings'
import { now as clockNow } from '../../lib/clock'
import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { sendWorkshopCancelledEmails } from '../notifications/send-booking-email'
import { readInstructors, recordSessionCancelledByAdmin, workshopFacts } from '../attention/session-updates'

/**
 * Cancel a workshop and all confirmed workshop bookings. **Nobody is refunded
 * automatically**: each booking is marked cancelled with
 * refund_outcome='n_a' rather than falsely claiming stripe_refunded, and the
 * admin decides, one member at a time, from that member's page — where a paid
 * booking cancelled here stays listed with its Refund action
 * (`listWorkshopPurchases`). Refunding it later is what records it refunded.
 *
 * Write permission is checked HERE rather than by a path prefix at the router,
 * because this action is mounted under two paths (/workshops/:id/cancel and
 * /schedule/workshops/:id/cancel). A prefix gate has to be repeated per mount
 * and a third mount silently re-opens the hole; the check travels with the
 * action instead.
 */
export async function cancelWorkshop(
  tenantId: string,
  workshopId: string,
  staffId: string,
  actorRole: string,
) {
  if (actorRole !== 'admin') {
    throw new ForbiddenError('forbidden_role', { required: ['admin'], actual: actorRole })
  }
  const { row, affected } = await db.transaction(async tx => {
    const [existing] = await tx
      .select()
      .from(workshops)
      .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
      .for('update')
      .limit(1)
    if (!existing) throw new NotFoundError('workshop_not_found')
    if (existing.lifecycle === 'cancelled') {
      throw new ConflictError('workshop_already_cancelled')
    }

    // One whose last day is over was held: cancelling it would take its
    // instructors' pay out of a month already settled. The class path's rule
    // (`class_completed`, bookings/cancel-class.ts); between its days it still can be.
    const now = clockNow()
    const [last] = await tx
      .select({ endsAt: max(workshopDays.endsAt) })
      .from(workshopDays)
      .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, workshopId)))
    if (last?.endsAt && now > last.endsAt) {
      throw new ConflictError('workshop_ended', {
        message: 'This workshop has ended, so it can no longer be cancelled. Refund anyone from their customer page.',
      })
    }

    const [row] = await tx
      .update(workshops)
      .set({
        lifecycle: 'cancelled',
        cancelledAt: now,
        cancelledByStaffId: staffId,
      })
      .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
      .returning()

    // Everyone teaching it is told.
    // A workshop with no day was never on anyone's schedule: nothing to name.
    const facts = await workshopFacts(tenantId, workshopId)
    if (facts) {
      await recordSessionCancelledByAdmin(tenantId, {
        actorStaffId: staffId,
        kind: 'workshop',
        sessionId: workshopId,
        subject: facts.subject,
        startsAt: facts.startsAt,
        instructorIds: (await readInstructors(tenantId, 'workshop', workshopId)).instructorIds,
      })
    }

    const affected = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          eq(bookings.kind, 'workshop'),
          eq(bookings.workshopId, workshopId),
          eq(bookings.state, 'confirmed'),
        ),
      )
      .for('update')

    if (affected.length) {
      await tx
        .update(bookings)
        .set({
          state: 'cancelled',
          refundOutcome: 'n_a',
          checkInState: 'n_a',
          cancelledAt: now,
        })
        .where(
          and(
            eq(bookings.tenantId, tenantId),
            eq(bookings.kind, 'workshop'),
            eq(bookings.workshopId, workshopId),
            eq(bookings.state, 'confirmed'),
          ),
        )
    }

    return { row: row!, affected }
  })

  // NTF-10: every attendee is told, with what they paid, once the request's
  // transaction has committed (`afterCommit`). Never throws.
  afterCommit(() => sendWorkshopCancelledEmails(tenantId, affected.map(b => b.id)))
  return row
}
