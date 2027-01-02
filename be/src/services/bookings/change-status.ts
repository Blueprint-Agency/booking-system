/**
 * Staff change a booking's **Status** from the attendance table: one action
 * behind the dropdown, whatever it changes from and to, at any time.
 *
 * What may become what, and what that does to the credit and the place, is
 * `statusOptions` (`./status.ts`), read here by the table's own read, so the
 * change is the one the table offered. It is made by the service that has always
 * made it, in one transaction:
 *
 *   - Attended, and Booked (a mark taken back) — `markAttendance` (`./check-in.ts`);
 *   - No-show — `markNoShow` (`./no-show.ts`);
 *   - Late cancel and Cancelled — a Staff cancel that keeps or returns the credit
 *     (`./cancel.ts`), which frees the place and promotes from the Waitlist;
 *   - Cancelled, from a Late cancel — `returnLateCancelCredit`;
 *   - a cancelled booking to anything else — `./bring-back.ts`.
 *
 * Each is one step: a mark taken back and the new status are written together, or
 * neither is.
 *
 * The booking is held for the whole of it, and the caller says what they saw it
 * as, so of two staff pressing together one changes it and the other is told
 * (`status_changed`), or finds it done. They say too what they were told becomes
 * of the credit: if that is no longer so, nothing is changed and they are asked
 * again (`status_effect_changed`).
 */
import { and, eq } from 'drizzle-orm'
import { afterCommit, retryingTransaction } from '../../db'
import type { BookingStatus } from '../../db/enums'
import { bookings } from '../../db/schema/bookings'
import { classes, ptSessions } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { sendClassBookingEmail } from '../notifications/send-booking-email'
import { sendStudioCancelledBookingEmail } from '../notifications/send-notices'
import { lockPackages } from '../packages/ledger'
import type { Tx } from '../schedule/roster'
import { tenantTimezone } from '../tenants/tenants'
import {
  attendanceTable,
  readRosterBookings,
  type AttendanceTable,
  type RosterBooking,
  type RosterSession,
} from './attendance-table'
import { bringBack, recordAsLateCancel } from './bring-back'
import { cancelBookingInTx, returnLateCancelCredit, sendCancelEmails, type CancelInput } from './cancel'
import { markAttendance, windowMinutes, type CheckInSource } from './check-in'
import { checkInOpensAt } from './check-in-window'
import { lockForCancel } from './lock-for-cancel'
import { clashError, lockMemberTime, memberClash } from './member-time'
import { markNoShow } from './no-show'
import { isLive, type CreditEffect, type StatusChoice } from './status'

export interface ChangeStatusInput {
  bookingId: string
  /** What the staff member saw it as when they chose. */
  from: BookingStatus
  to: BookingStatus
  staffId: string
  source: CheckInSource
  /** Manage rosters, which cancelling a booking or bringing one back needs. An Admin always has it. */
  managesRosters: boolean
  /** What they were told becomes of the credit. Left out, the change does what it can. */
  credit?: CreditEffect
  /** An Admin was told the class is full, and goes over. Ignored for an Instructor. */
  overbook?: boolean
  /** They were told of the member's booking at an overlapping time. */
  allowClash?: boolean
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
  const changesRoster = !isLive(from) || !isLive(to)
  // Before anything is said of the booking, as the permission on a cancel is.
  if (changesRoster && !managesRosters) throw new ForbiddenError('forbidden_permission', { required: 'manage_rosters' })
  const reader = {
    timezone: await tenantTimezone(tenantId),
    mayCancel: managesRosters,
    withContact: source === 'admin',
  }

  const session = await retryingTransaction('booking status change', async tx => {
    // A cancel, a booking and a promotion all hold the class before its
    // bookings; taken the other way round, two of them could wait for each other.
    if (changesRoster) await lockForCancel(tx, tenantId, { bookingIds: [bookingId] })
    const held = await holdBooking(tx, tenantId, bookingId)
    if (source === 'instructor' && held.instructorId !== staffId) {
      throw new ForbiddenError('not_your_session', { message: 'This booking is for a session you are not teaching.' })
    }
    // Then the member's time and their package, in a booking's own order, so what
    // is read of the package below is what the ledger finds.
    if (changesRoster && held.cancelled && to !== 'cancelled') {
      await lockMemberTime(tx, tenantId, [held.clientId])
      if (held.clientPackageId) await lockPackages(tx, tenantId, { packageIds: [held.clientPackageId] })
    }
    const now = clockNow()
    const booking = (await readRosterBookings(tenantId, [held.session], { ...reader, now }))
      .get(held.session.id)!
      .find(b => b.bookingId === bookingId)!

    if (booking.status === to) return held.session
    if (booking.status !== from) {
      throw new ConflictError('status_changed', {
        message: `Someone else changed this booking to ${STATUS_NAME[booking.status]}. Nothing was changed.`,
        status: booking.status,
      })
    }
    const choice = booking.options.find(c => c.to === to)
    if (!choice) throw refusal(booking, held.session, to)
    if (input.credit && input.credit !== choice.credit) {
      throw new ConflictError('status_effect_changed', {
        message: 'The credit changed while this was open. Please check again.',
      })
    }
    if (choice.takesPlace) await refuseWithoutPlace(tx, tenantId, held, booking, choice, { ...input, now })

    const started = held.session.startsAt <= now
    const by = { bookingId, source, staffId, now }
    if (!isLive(from)) {
      if (to === 'cancelled') {
        const { clientId, clientPackageId } = held
        const creditsUsed = booking.creditsUsed ?? 0
        await returnLateCancelCredit(tx, tenantId, { id: bookingId, clientId, clientPackageId, creditsUsed }, staffId)
      } else if (to === 'late_cancel') {
        await recordAsLateCancel(tx, tenantId, held, choice, by)
        // The email that told them it was cancelled said the credit came back.
        // The one a staff late cancel sends says it did not; it also says the
        // studio cancelled, so a member who cancelled themselves is not sent it.
        if (!started && choice.credit === 'taken' && booking.cancellation?.actor !== 'member') {
          afterCommit(() => sendStudioCancelledBookingEmail(tenantId, { bookingId, refundOutcome: 'forfeited' }))
        }
      } else {
        const on = { ...held, classId: held.session.id, capacities: held.session.capacities!, started }
        await bringBack(tx, tenantId, on, choice, { ...by, overbook: input.overbook ?? false })
        // They were told it was cancelled: a booking's own confirmation tells them
        // it stands. Not one marked a No-show, who is not expected, and nobody is
        // written to about a class that has started.
        if (!started && to !== 'no_show') afterCommit(() => sendClassBookingEmail(tenantId, bookingId))
      }
    } else if (to === 'attended' || to === 'booked') {
      await markAttendance(tenantId, { bookingId, staffId, attended: to === 'attended', source, anyTime: true })
    } else if (to === 'no_show') {
      await markNoShow(tenantId, { bookingId, actorStaffId: staffId, source, undoMark: from === 'attended', anyTime: true })
    } else {
      const cancel: CancelInput = {
        bookingId,
        source,
        actorStaffId: staffId,
        credit: to === 'cancelled' ? 'return' : 'keep',
        undoMark: from !== 'booked',
      }
      const cancelled = await cancelBookingInTx(tx, tenantId, cancel)
      // Once the class has started this is a record being put right, and may be
      // put right again: nobody is written to, as when it is brought back.
      if (!started) sendCancelEmails(tenantId, cancel, cancelled)
    }
    return held.session
  })

  const booked = await readRosterBookings(tenantId, [session], { ...reader, now: clockNow() })
  return { status: to, table: attendanceTable(booked.get(session.id)!) }
}

/** Why a change is not among the booking's choices, in words. */
function refusal(b: RosterBooking, session: RosterSession, to: BookingStatus): ConflictError {
  const isClass = session.kind === 'class'
  if (!session.active) {
    return new ConflictError('session_cancelled', {
      message: `This ${isClass ? 'class' : 'session'} was cancelled, so its bookings can't be changed.`,
    })
  }
  const message = !isClass
    ? isLive(b.status)
      ? 'A private session is cancelled from its own page.'
      : "A cancelled private session can't be brought back from here."
    : to === 'late_cancel'
      ? "A ClassPass booking spent no credit here, so it can't be a late cancel."
      : "ClassPass cancelled this booking, so it can't be brought back here."
  return new ConflictError('status_change_not_allowed', { message })
}

/**
 * A booking brought back takes its place as Add member would: never for a
 * blocked member while the class is still to come, never beside another of the member's on the class, over the class's places only by an Admin
 * who was told, and at an overlapping time only by staff who were told. Once the
 * class has started an overlap is history, and is not asked about.
 */
async function refuseWithoutPlace(
  tx: Tx,
  tenantId: string,
  held: HeldBooking,
  booking: RosterBooking,
  choice: StatusChoice,
  { source, overbook, allowClash, now }: Pick<ChangeStatusInput, 'source' | 'overbook' | 'allowClash'> & { now: Date },
): Promise<void> {
  const { other } = choice
  if (choice.blocked) {
    throw new ConflictError('client_blocked', { message: 'This member is blocked. Unblock them first.' })
  }
  if (other) {
    throw new ConflictError('already_booked', {
      message: `${booking.name} has another booking on this class, ${other.code}, marked ${STATUS_NAME[other.status]}. Change that one instead.`,
      booking_id: other.id,
      code: other.code,
    })
  }
  if (choice.full && source === 'instructor') {
    throw new ConflictError('class_full', { message: 'This class is full. Ask an admin to bring them back.' })
  }
  if (choice.full && !overbook) {
    throw new ConflictError('class_full', { message: 'This class is full now. Nothing was saved. Read it again, then choose.' })
  }
  const { startsAt } = held.session
  if (allowClash || startsAt <= now) return
  const window = { startsAt, endsAt: held.endsAt }
  const clash = await memberClash(tx, tenantId, held.clientId, window, { kind: 'class', id: held.session.id })
  if (clash) throw await clashError(tx, tenantId, held.clientId, clash)
}

interface HeldBooking {
  clientId: string
  clientPackageId: string | null
  /** Cancelled, a Late cancel included. */
  cancelled: boolean
  session: RosterSession
  endsAt: Date
  instructorId: string
}

/** The booking, held until the transaction ends, and the session it is for. */
async function holdBooking(tx: Tx, tenantId: string, bookingId: string): Promise<HeldBooking> {
  const [held] = await tx
    .select({
      kind: bookings.kind,
      state: bookings.state,
      clientId: bookings.clientId,
      clientPackageId: bookings.clientPackageId,
      classId: bookings.classId,
      ptSessionId: bookings.ptSessionId,
    })
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .for('update')
    .limit(1)
  if (!held) throw new NotFoundError('booking_not_found')
  const { kind, clientId, clientPackageId } = held
  if (kind === 'workshop') {
    throw new BadRequestError('workshop_check_in_unsupported', { message: 'Workshop attendance isn’t marked here.' })
  }
  const booking = { clientId, clientPackageId, cancelled: held.state === 'cancelled' }
  const minutes = await windowMinutes(tx, tenantId)

  if (kind === 'class') {
    const [cls] = await tx
      .select({
        startsAt: classes.startsAt,
        endsAt: classes.endsAt,
        lifecycle: classes.lifecycle,
        instructorId: classes.mainInstructorId,
        capacityOnline: classes.capacityOnline,
        capacityBuffer: classes.capacityBuffer,
      })
      .from(classes)
      .where(and(eq(classes.tenantId, tenantId), eq(classes.id, held.classId!)))
      .limit(1)
    if (!cls) throw new NotFoundError('class_not_found')
    const { startsAt, endsAt, lifecycle, instructorId, ...capacities } = cls
    const session: RosterSession = {
      kind,
      id: held.classId!,
      startsAt,
      attendanceOpensAt: checkInOpensAt(startsAt, minutes),
      active: lifecycle === 'active',
      capacities,
    }
    return { ...booking, session, endsAt, instructorId }
  }
  const [pt] = await tx
    .select({
      startsAt: ptSessions.startsAt,
      endsAt: ptSessions.endsAt,
      lifecycle: ptSessions.lifecycle,
      instructorId: ptSessions.instructorId,
    })
    .from(ptSessions)
    .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, held.ptSessionId!)))
    .limit(1)
  if (!pt) throw new NotFoundError('pt_session_not_found')
  const { startsAt, endsAt, lifecycle, instructorId } = pt
  const session: RosterSession = {
    kind,
    id: held.ptSessionId!,
    startsAt,
    attendanceOpensAt: checkInOpensAt(startsAt, minutes),
    active: lifecycle === 'active',
    capacities: null,
  }
  return { ...booking, session, endsAt, instructorId }
}
