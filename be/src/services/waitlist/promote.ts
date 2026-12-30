/**
 * Promotion: a freed online seat goes to the head of the class's line
 * (spec-waitlist.md §5).
 *
 * `promoteFromWaitlist` runs inside the transaction that freed the seat —
 * `cancelBooking`, so a member cancel, an admin cancel and a Refund- or
 * complimentary-driven cancel all promote the same way — under the class row
 * lock. Two cancels at once therefore take turns: the second sees the seat the
 * first filled, and one waiting member is booked once and debited once.
 *
 * Inside the Cancellation Window nobody is moved automatically: a promoted
 * member must always be able to cancel free. Staff fill those seats by hand.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { waitlistEntries } from '../../db/schema/bookings'
import { classes } from '../../db/schema/schedule'
import { classTypes, locations } from '../../db/schema/catalog'
import { clients, staffUsers } from '../../db/schema/identity'
import type { Tx } from '../schedule/roster'
import { bookClassPassEntry, holdsSeat, lockClass, payAndBook } from '../bookings/book'
import { lockMemberTime } from '../bookings/member-time'
import { lockPackages } from '../packages/ledger'
import { attendanceCapacity, countSeats } from '../bookings/seats'
import { sendTemplatedEmail } from '../notifications/send'
import { tenantTimezone } from '../tenants/tenants'
import { reportError } from '../../shared/logger'
import { emailWhen } from '../notifications/email-dates'
import { beforeWindow, nextToPromote, waitlistClosesAt, type PromotionOutcome } from './rules'
import { waitingLine } from './line'
import { classCancelWindow } from '../policy/cancel-window'
import { blockedMember } from '../clients/blocked'
import { bookingBannedUntil } from '../clients/booking-ban'

export interface Promotion {
  entryId: string
  bookingId: string
  clientId: string
  classId: string
  /** A ClassPass waiting entry, booked as a ClassPass booking: its member is not emailed. */
  classPass?: boolean
}

/**
 * Fill the class's free online seats from its line, in order. A member whose
 * package cannot pay now, or who holds a booking at an overlapping time, is
 * skipped and stays `waiting` — buying a package, or cancelling the other
 * booking, puts them back in contention for the next seat. A member under a
 * Booking ban is skipped the same way until it ends, and a blocked one until they
 * are unblocked. A ClassPass waiting entry is booked as a ClassPass booking (`bookClassPassEntry`): ClassPass
 * paid, so no package is asked for and a clash does not skip it. Returns who
 * was booked, for the caller to email once the transaction has committed.
 *
 * `withinAttendance` stops it at attendance capacity too, for a class's edit: a
 * new online seat is room for nobody while a member in a buffer or an overbook
 * seat fills it.
 */
export async function promoteFromWaitlist(
  tx: Tx,
  tenantId: string,
  classId: string,
  now: Date,
  { withinAttendance = false }: { withinAttendance?: boolean } = {},
): Promise<Promotion[]> {
  const promotable = await promotableLine(tx, tenantId, classId, now)
  if (!promotable) return []
  const { cls, line } = promotable
  const outcomes = new Map<string, PromotionOutcome>()
  const promoted: Promotion[] = []

  for (;;) {
    const counts = await countSeats(tx, tenantId, classId)
    if (counts.onlineUsed >= cls.capacityOnline) break
    if (withinAttendance && counts.attending >= attendanceCapacity(cls)) break
    const next = nextToPromote(line, outcomes)
    if (!next) break

    // A member already holding a seat is never booked twice. Booking by hand
    // settles their place in line, so this is a guard, not a path.
    if (await holdsSeat(tx, tenantId, next.clientId, classId)) {
      outcomes.set(next.id, 'already_booked')
      continue
    }

    const stillWaiting = and(
      eq(waitlistEntries.tenantId, tenantId),
      eq(waitlistEntries.id, next.id),
      eq(waitlistEntries.status, 'waiting'),
    )
    const [claimed] = await tx
      .select({ id: waitlistEntries.id })
      .from(waitlistEntries)
      .where(stillWaiting)
      .for('update', { skipLocked: true })
      .limit(1)
    if (!claimed) {
      outcomes.set(next.id, 'not_waiting')
      continue
    }

    let bookingId: string
    if (next.classpassReservationId) {
      const booked = await bookClassPassEntry(
        tx,
        tenantId,
        cls,
        { clientId: next.clientId, reservationId: next.classpassReservationId },
        'online',
        now,
      )
      if (!booked) {
        outcomes.set(next.id, 'already_booked')
        continue
      }
      bookingId = booked.bookingId
    } else {
      // Blocked since they joined: they could not sign in to see or cancel it.
      if (await blockedMember(tx, tenantId, next.clientId)) {
        outcomes.set(next.id, 'client_blocked')
        continue
      }
      // Banned since they joined, or put in line by staff: a freed seat is not theirs to take.
      if (await bookingBannedUntil(tx, tenantId, next.clientId, now)) {
        outcomes.set(next.id, 'booking_banned')
        continue
      }
      // Nobody is there to pick, so the Default payer pays. A member who has
      // since booked something at an overlapping time is skipped, not moved:
      // nobody is there to say "book anyway".
      const paid = await payAndBook(tx, tenantId, cls, { clientId: next.clientId, seat: 'online', clientPackageId: null, now, by: 'system' })
      if (!paid.ok) {
        outcomes.set(next.id, paid.refusal)
        continue
      }
      bookingId = paid.booking.bookingId
    }

    await tx
      .update(waitlistEntries)
      .set({ status: 'promoted', bookingId, resolvedAt: now, resolvedBy: 'system' })
      .where(stillWaiting)
    outcomes.set(next.id, 'promoted')
    promoted.push({
      entryId: next.id,
      bookingId,
      clientId: next.clientId,
      classId,
      ...(next.classpassReservationId ? { classPass: true } : {}),
    })
  }

  return promoted
}

async function promotableLine(tx: Tx, tenantId: string, classId: string, now: Date) {
  const cls = await lockClass(tx, tenantId, classId)
  if (!cls || cls.lifecycle !== 'active') return null
  if (!beforeWindow(cls.startsAt, await classCancelWindow(tenantId), now)) return null
  return { cls, line: await waitingLine(tx, tenantId, classId, now) }
}

export async function lockPromotionHead(
  tx: Tx,
  tenantId: string,
  classId: string,
  refundPackageId: string | null,
  now: Date,
): Promise<void> {
  const promotable = await promotableLine(tx, tenantId, classId, now)
  const head = promotable && nextToPromote(promotable.line, new Map())
  if (!head) return
  await lockMemberTime(tx, tenantId, [head.clientId])
  await lockPackages(tx, tenantId, { clientIds: [head.clientId], packageIds: refundPackageId ? [refundPackageId] : [] })
}

/**
 * Email each promoted member `class_waitlist_promoted` (§11). Runs after the
 * booking has committed and never throws: a missing template or a mail fault
 * must not undo a seat that is already theirs. Failures are reported. A
 * ClassPass waiting entry's member is not emailed: they are ClassPass's, not
 * a member of the app, and ClassPass already told them they have a spot.
 */
export async function sendPromotionEmails(tenantId: string, all: readonly Promotion[]): Promise<void> {
  const promotions = all.filter(p => !p.classPass)
  if (promotions.length === 0) return
  // One window for every class: read once, on the first email that needs it.
  let windowHours: number | undefined
  // The studio's clock, once for every email.
  let when: Intl.DateTimeFormat
  try {
    when = emailWhen(await tenantTimezone(tenantId))
  } catch (err) {
    reportError(err, 'waitlist promotion email failed', { scope: 'waitlist' })
    return
  }
  for (const p of promotions) {
    try {
      const [row] = await db
        .select({
          clientName: clients.name,
          clientEmail: clients.email,
          className: classTypes.name,
          startsAt: classes.startsAt,
          locationName: locations.name,
          instructorName: staffUsers.name,
        })
        .from(classes)
        .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
        .innerJoin(locations, eq(locations.id, classes.locationId))
        .innerJoin(staffUsers, eq(staffUsers.id, classes.mainInstructorId))
        .innerJoin(clients, and(eq(clients.tenantId, classes.tenantId), eq(clients.id, p.clientId)))
        .where(and(eq(classes.tenantId, tenantId), eq(classes.id, p.classId)))
        .limit(1)
      if (!row) continue
      windowHours ??= await classCancelWindow(tenantId)
      const cancelBy = waitlistClosesAt(row.startsAt, windowHours)

      await sendTemplatedEmail({
        tenantId,
        slug: 'class_waitlist_promoted',
        recipient: { email: row.clientEmail, userId: p.clientId, userKind: 'client' },
        variables: {
          client_name: row.clientName,
          class_name: row.className,
          date: when.format(row.startsAt),
          location: row.locationName,
          instructor_name: row.instructorName || 'your instructor',
          cancel_by: when.format(cancelBy),
        },
      })
    } catch (err) {
      reportError(err, 'waitlist promotion email failed', { scope: 'waitlist', bookingId: p.bookingId })
    }
  }
}
