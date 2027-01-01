/**
 * Staff change a booking's **Status** from the attendance table: one action
 * behind the dropdown, whatever it changes from and to.
 *
 * What may become what is `statusOptions` (`./status.ts`), the same answer the
 * table was given. The change itself is made by the service that has always made
 * it, in one transaction:
 *
 *   - Attended, and Booked (a mark taken back) — `markAttendance` (`./check-in.ts`);
 *   - No-show — `markNoShow` (`./no-show.ts`);
 *   - Late cancel and Cancelled — a Staff cancel that keeps or returns the credit
 *     (`./cancel.ts`), which frees the place and promotes from the Waitlist;
 *   - Cancelled, from a Late cancel — `returnLateCancelCredit`.
 *
 * Attended to No-show and back, and either of them to a cancel, are one step: the
 * mark is taken back and the new status written together, or neither is.
 *
 * The booking is held for the whole of it, and the caller says what they saw it
 * as, so of two staff pressing together one changes it and the other is told
 * (`status_changed`), or finds it done.
 */
import { and, eq } from 'drizzle-orm'
import { retryingTransaction } from '../../db'
import type { BookingStatus } from '../../db/enums'
import { bookings, cancellations } from '../../db/schema/bookings'
import { purchases } from '../../db/schema/ledger'
import { clientPackages } from '../../db/schema/packages'
import { classes, ptSessions } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import type { Tx } from '../schedule/roster'
import { tenantTimezone } from '../tenants/tenants'
import { attendanceTable, readRosterBookings, type AttendanceTable, type RosterSession } from './attendance-table'
import { cancelBookingInTx, returnLateCancelCredit, sendCancelEmails, type CancelInput } from './cancel'
import { markAttendance, windowMinutes, type CheckInSource } from './check-in'
import { checkInOpensAt } from './check-in-window'
import { lockForCancel } from './lock-for-cancel'
import { markNoShow } from './no-show'
import { bookingStatusSql, statusOptions, type StatusFacts } from './status'

export interface ChangeStatusInput {
  bookingId: string
  /** What the staff member saw it as when they chose. */
  from: BookingStatus
  to: BookingStatus
  staffId: string
  source: CheckInSource
  /** Manage rosters, which every change that cancels a booking needs. An Admin always has it. */
  managesRosters: boolean
}

export interface ChangeStatusResult {
  status: BookingStatus
  /** The session's table as it stands now, so the page that asked shows the change at once. */
  table: AttendanceTable
}

const STATUS_NAME: Record<BookingStatus, string> = {
  booked: 'Booked',
  attended: 'Attended',
  no_show: 'No-show',
  late_cancel: 'Late cancel',
  cancelled: 'Cancelled',
}

export async function changeBookingStatus(tenantId: string, input: ChangeStatusInput): Promise<ChangeStatusResult> {
  const { bookingId, from, to, staffId, source, managesRosters } = input
  const cancels = to === 'late_cancel' || to === 'cancelled'
  // Before anything is said of the booking, as the permission on a cancel is.
  if (cancels && !managesRosters) throw new ForbiddenError('forbidden_permission', { required: 'manage_rosters' })

  const session = await retryingTransaction('booking status change', async tx => {
    // A cancel holds the class before its booking; taken the other way round,
    // two of them could wait for each other.
    if (cancels) await lockForCancel(tx, tenantId, { bookingIds: [bookingId] })
    const b = await holdBooking(tx, tenantId, bookingId)
    if (source === 'instructor' && b.instructorId !== staffId) {
      throw new ForbiddenError('not_your_session', { message: 'This booking is for a session you are not teaching.' })
    }
    if (b.facts.status === to) return b.session
    if (b.facts.status !== from) {
      throw new ConflictError('status_changed', {
        message: `Someone else changed this booking to ${STATUS_NAME[b.facts.status]}. Nothing was changed.`,
        status: b.facts.status,
      })
    }
    refuseUnlessPossible(b.facts, to, managesRosters)

    if (to === 'attended' || to === 'booked') {
      await markAttendance(tenantId, { bookingId, staffId, attended: to === 'attended', source })
    } else if (to === 'no_show') {
      await markNoShow(tenantId, { bookingId, actorStaffId: staffId, source, undoMark: from === 'attended' })
    } else if (from === 'late_cancel') {
      await returnLateCancelCredit(tx, tenantId, { id: bookingId, ...b.paid, creditsUsed: b.facts.creditsUsed }, staffId)
    } else {
      const cancel: CancelInput = {
        bookingId,
        source,
        actorStaffId: staffId,
        credit: to === 'cancelled' ? 'return' : 'keep',
        undoMark: from !== 'booked',
      }
      sendCancelEmails(tenantId, cancel, await cancelBookingInTx(tx, tenantId, cancel))
    }
    return b.session
  })

  const booked = await readRosterBookings(tenantId, [session], {
    now: clockNow(),
    timezone: await tenantTimezone(tenantId),
    mayCancel: managesRosters,
    withContact: source === 'admin',
  })
  return { status: to, table: attendanceTable(booked.get(session.id)!) }
}

/**
 * Refuse a change no rule allows at any time: bringing a cancelled booking back, a
 * Late cancel on a ClassPass booking, cancelling a private session from here. A
 * change that is only too early, or whose credit can't go back, passes: the
 * service that makes it refuses it in its own words.
 */
function refuseUnlessPossible(b: StatusFacts, to: BookingStatus, mayCancel: boolean): void {
  if (!b.sessionActive && b.status !== 'late_cancel' && b.status !== 'cancelled') {
    throw new ConflictError('session_cancelled', {
      message: `This ${b.kind === 'class' ? 'class' : 'session'} was cancelled, so its attendance can't be changed.`,
    })
  }
  const { choices, blocked } = statusOptions(b, { now: clockNow(), mayCancel })
  const tooEarly = to === 'no_show' && (b.status === 'booked' || b.status === 'attended')
  if (tooEarly || [...choices, ...blocked].some(c => c.to === to)) return
  throw new ConflictError('status_change_not_allowed', {
    message:
      b.status === 'cancelled' || b.status === 'late_cancel'
        ? `A ${STATUS_NAME[b.status]} booking can't be changed to ${STATUS_NAME[to]}. To book them again, use Add member.`
        : b.kind === 'pt'
          ? 'A private session is cancelled from its own page.'
          : `This booking can't be changed to ${STATUS_NAME[to]}.`,
  })
}

/** The booking, held until the transaction ends, with what its Status rules read. */
async function holdBooking(tx: Tx, tenantId: string, bookingId: string) {
  const [held] = await tx
    .select({ kind: bookings.kind })
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .for('update')
    .limit(1)
  if (!held) throw new NotFoundError('booking_not_found')
  if (held.kind === 'workshop') {
    throw new BadRequestError('workshop_check_in_unsupported', { message: 'Workshop attendance isn’t marked here.' })
  }

  // Read once it is held, so it is the status the last change left.
  const [row] = await tx
    .select({
      status: bookingStatusSql('bookings', 'cancellations'),
      source: bookings.source,
      clientId: bookings.clientId,
      clientPackageId: bookings.clientPackageId,
      creditsUsed: bookings.creditsOrSessionsUsed,
      packageExpiresAt: clientPackages.expiresAt,
      purchaseStatus: purchases.status,
      cls: { id: classes.id, startsAt: classes.startsAt, lifecycle: classes.lifecycle, instructorId: classes.mainInstructorId },
      pt: {
        id: ptSessions.id,
        startsAt: ptSessions.startsAt,
        lifecycle: ptSessions.lifecycle,
        instructorId: ptSessions.instructorId,
      },
    })
    .from(bookings)
    .leftJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .leftJoin(ptSessions, and(eq(ptSessions.tenantId, bookings.tenantId), eq(ptSessions.id, bookings.ptSessionId)))
    .leftJoin(cancellations, and(eq(cancellations.tenantId, bookings.tenantId), eq(cancellations.bookingId, bookings.id)))
    .leftJoin(
      clientPackages,
      and(eq(clientPackages.tenantId, bookings.tenantId), eq(clientPackages.id, bookings.clientPackageId)),
    )
    .leftJoin(purchases, and(eq(purchases.tenantId, bookings.tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .limit(1)
  const on = row?.cls ?? row?.pt
  if (!row || !on) throw new NotFoundError(held.kind === 'class' ? 'class_not_found' : 'pt_session_not_found')

  const session: RosterSession = {
    kind: held.kind,
    id: on.id,
    startsAt: on.startsAt,
    attendanceOpensAt: checkInOpensAt(on.startsAt, await windowMinutes(tx, tenantId)),
    active: on.lifecycle === 'active',
  }
  const facts: StatusFacts = {
    status: row.status,
    kind: held.kind,
    source: row.source,
    sessionActive: session.active,
    startsAt: session.startsAt,
    attendanceOpensAt: session.attendanceOpensAt,
    creditsUsed: row.creditsUsed ?? 0,
    package: row.clientPackageId
      ? { voided: row.purchaseStatus === 'refunded', expiresAt: row.packageExpiresAt }
      : null,
  }
  return {
    facts,
    session,
    instructorId: on.instructorId,
    paid: { clientId: row.clientId, clientPackageId: row.clientPackageId },
  }
}
