import { and, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db'
import {
  classes,
  classSupportingInstructors,
  ptSessions,
  ptSessionClients,
  ptSessionSupportingInstructors,
  classTypes,
  locations,
  rooms,
  staffUsers,
  clients,
  bookings,
  clientPackages,
  ptPackages,
  ptRequests,
} from '../../db/schema'
import type { BookingSeat, BookingSource, ClassDifficulty, ClientPackageKind } from '../../db/enums'
import { ForbiddenError, NotFoundError } from '../../shared/errors'
import { ptSeats, sessionCheckInState, type SessionCheckInState } from '../bookings/session-check-in'
import { attendanceCapacity, countSeats, type SeatCounts } from '../bookings/seats'
import { waitlistEnabled } from '../waitlist/line'
import { waitlistPanel, type WaitlistPanelRow } from '../waitlist/staff'
import { staffCancelPreview,type StaffCancelPreview } from '../bookings/staff-cancel-preview'
import type { CancellationSummary } from '../bookings/cancellation-summary'
import type { RosterContact, RosterPackage } from '../bookings/roster-member'
import { attendanceTable, readRosterBookings, type AttendanceTable } from '../bookings/attendance-table'
import { windowMinutes } from '../bookings/check-in'
import { checkInOpensAt } from '../bookings/check-in-window'
import { classCancelWindow } from '../policy/cancel-window'
import { tenantTimezone } from '../tenants/tenants'
import { now as clockNow } from '../../lib/clock'
import { nameRule, readClassRule, type NamedPackageRule } from './package-rules'
import { mayBeCancelledAfterStart } from '../pt-sessions/started'

export interface NamedRef {
  id: string
  name: string
}

export interface ClassAttendee {
  bookingId: string
  client: NamedRef & { photo_url: string | null }
  /** How to reach them. For Admins only: null on the Instructor's read. */
  contact: RosterContact | null
  packageKind: ClientPackageKind | null
  /** The package that paid, as it stands now; null when none did. */
  package: RosterPackage | null
  creditsUsed: number
  checkInState: 'pending' | 'attended' | 'no_show' | 'n_a'
  code: string
  /** Which seat the booking holds; the roster tags `buffer` and `overbook`. */
  seat: BookingSeat
  /** How the booking reached the studio; the roster badges a ClassPass booking. */
  source: BookingSource
  /** The booking was made by a waitlist promotion, automatic or by staff. */
  promotedFromWaitlist: boolean
  /** What the staff cancel dialog asks from; null on a row it is not offered on. */
  cancelPreview: StaffCancelPreview | null
}

/** A booking cancelled off the class: listed apart from the roster, never checked in. */
export interface ClassCancelledBooking {
  bookingId: string
  client: NamedRef
  creditsUsed: number
  /** When they had been checked in, on a class cancelled while they were there. */
  checkedInAt: Date | null
  cancellation: CancellationSummary
}

export interface ClassDetail {
  id: string
  lifecycle: 'active' | 'cancelled'
  startsAt: Date
  endsAt: Date
  classType: NamedRef | null
  /** The Class Type's Entity; null for a type that has none yet. */
  entityId: string | null
  difficulty: ClassDifficulty
  instructor: NamedRef | null
  mainInstructorId: string
  instructorPaySgd: number | null
  supportingInstructorIds: string[]
  supportingInstructors: (NamedRef & { paySgd: number | null })[]
  location: NamedRef | null
  room: NamedRef | null
  capacityOnline: number
  capacityWaitlist: number
  capacityBuffer: number
  creditCost: number
  /** Which packages may pay for the class, each named. */
  packageRule: NamedPackageRule
  /** Every booking holding a seat, no-shows included — the same number as `seats.attending`. */
  bookedCount: number
  /** Online plus buffer seats; the waitlist is not a seat. */
  attendanceCapacity: number
  seats: SeatCounts
  /** Every booking of it, as the attendance table shows them. */
  attendance: AttendanceTable
  // The two lists a portal bundle from before the table reads.
  attendees: ClassAttendee[]
  /** Bookings cancelled off it, newest cancellation first. */
  cancelledBookings: ClassCancelledBooking[]
  /** The class's line in queue order, with whether each member could pay now. */
  waitlist: WaitlistPanelRow[]
  /** The studio's waitlist switch. Off, the line above still lists and can be worked. */
  waitlistEnabled: boolean
  checkInState: SessionCheckInState
  createdAt: Date
  scheduledBy: NamedRef | null
  /** The Class Series that created this class, if any. */
  seriesId: string | null
}

/** What the reader of a class may be given and may do; an Admin, all of it. */
type ClassReader = { withContact: boolean; mayCancel: boolean }

export async function getClassDetail(
  tenantId: string,
  id: string,
  reader: ClassReader = { withContact: true, mayCancel: true },
): Promise<ClassDetail> {
  // staffUsers is joined twice (instructor + creator) so the creator side is aliased.
  const creator = alias(staffUsers, 'creator')
  const [row] = await db
    .select({
      id: classes.id,
      lifecycle: classes.lifecycle,
      startsAt: classes.startsAt,
      endsAt: classes.endsAt,
      capacityOnline: classes.capacityOnline,
      capacityWaitlist: classes.capacityWaitlist,
      capacityBuffer: classes.capacityBuffer,
      creditCost: classes.creditCost,
      packageRuleMode: classes.packageRuleMode,
      instructorPaySgd: classes.instructorPaySgd,
      classTypeId: classes.classTypeId,
      classTypeName: classTypes.name,
      entityId: classTypes.entityId,
      difficulty: classTypes.difficulty,
      instructorId: classes.mainInstructorId,
      instructorName: staffUsers.name,
      locationId: classes.locationId,
      locationName: locations.name,
      roomId: classes.roomId,
      roomName: rooms.name,
      createdAt: classes.createdAt,
      scheduledById: classes.createdByStaffId,
      scheduledByName: creator.name,
      seriesId: classes.seriesId,
    })
    .from(classes)
    .leftJoin(classTypes, eq(classTypes.id, classes.classTypeId))
    .leftJoin(staffUsers, eq(staffUsers.id, classes.mainInstructorId))
    .leftJoin(locations, eq(locations.id, classes.locationId))
    .leftJoin(rooms, eq(rooms.id, classes.roomId))
    .leftJoin(creator, eq(creator.id, classes.createdByStaffId))
    .where(and(eq(classes.tenantId, tenantId), eq(classes.id, id)))
    .limit(1)
  if (!row) throw new NotFoundError('class_not_found')

  const seats = await countSeats(db, tenantId, id)

  const windowHours = await classCancelWindow(tenantId)
  const timezone = await tenantTimezone(tenantId)
  const now = clockNow()
  const session = {
    kind: 'class' as const,
    id,
    startsAt: row.startsAt,
    attendanceOpensAt: checkInOpensAt(row.startsAt, await windowMinutes(db, tenantId)),
    active: row.lifecycle === 'active',
    capacities: { capacityOnline: row.capacityOnline, capacityBuffer: row.capacityBuffer },
  }
  const booked = (await readRosterBookings(tenantId, [session], { now, timezone, ...reader })).get(id)!
  const attendance = attendanceTable(booked)

  // The confirmed attendees and the no-shows, in the order they booked.
  // A no-show is a decision on the roster, not a departure from it — leaving it
  // off would hide the row it was made on.
  const attendees: ClassAttendee[] = booked
    .filter(b => b.state !== 'cancelled')
    .sort((a, b) => a.bookedAt.getTime() - b.bookedAt.getTime())
    .map(b => ({
      bookingId: b.bookingId,
      client: { id: b.clientId, name: b.name, photo_url: b.photoUrl },
      contact: b.contact,
      packageKind: b.packageKind,
      package: b.package,
      creditsUsed: b.creditsUsed ?? 0,
      checkInState: b.checkInState,
      code: b.code,
      seat: b.seat!,
      source: b.bookingSource,
      promotedFromWaitlist: b.promotedFromWaitlist,
      cancelPreview: staffCancelPreview(
        {
          kind: 'class',
          state: b.state,
          checkInState: b.checkInState,
          creditsUsed: b.creditsUsed,
          packageName: b.classPackageName,
          packageKind: b.packageKind,
          startsAt: row.startsAt,
          classMoved: b.classMoved,
        },
        windowHours,
        now,
      ),
    }))

  const cancelledBookings: ClassCancelledBooking[] = booked
    .flatMap(b =>
      b.cancellation
        ? [
            {
              bookingId: b.bookingId,
              client: { id: b.clientId, name: b.name },
              creditsUsed: b.creditsUsed ?? 0,
              checkedInAt: b.checkedInAt,
              cancellation: b.cancellation,
            },
          ]
        : [],
    )
    .sort((a, b) => (b.cancellation.cancelledAt?.getTime() ?? 0) - (a.cancellation.cancelledAt?.getTime() ?? 0))

  const rule = await readClassRule(db, tenantId, row)
  const waitlist = await waitlistPanel(tenantId, {
    id: row.id,
    locationId: row.locationId,
    startsAt: row.startsAt,
    creditCost: row.creditCost,
    entityId: row.entityId ?? null,
    rule,
  })

  const supportingRows = await db
    .select({
      instructorId: classSupportingInstructors.instructorId,
      name: staffUsers.name,
      paySgd: classSupportingInstructors.paySgd,
    })
    .from(classSupportingInstructors)
    .leftJoin(staffUsers, eq(staffUsers.id, classSupportingInstructors.instructorId))
    .where(
      and(
        eq(classSupportingInstructors.tenantId, tenantId),
        eq(classSupportingInstructors.classId, id),
      ),
    )
  const supportingInstructors = supportingRows
    .map(r => ({
      id: r.instructorId,
      name: r.name ?? 'Instructor',
      paySgd: r.paySgd == null ? null : Number(r.paySgd),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const supportingInstructorIds = supportingInstructors.map(s => s.id)

  return {
    id: row.id,
    lifecycle: row.lifecycle as ClassDetail['lifecycle'],
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    classType: row.classTypeName ? { id: row.classTypeId, name: row.classTypeName } : null,
    entityId: row.entityId ?? null,
    difficulty: row.difficulty as ClassDifficulty,
    instructor: row.instructorName ? { id: row.instructorId, name: row.instructorName } : null,
    mainInstructorId: row.instructorId,
    instructorPaySgd: row.instructorPaySgd == null ? null : Number(row.instructorPaySgd),
    supportingInstructorIds,
    supportingInstructors,
    location: row.locationName ? { id: row.locationId, name: row.locationName } : null,
    room: row.roomId && row.roomName ? { id: row.roomId, name: row.roomName } : null,
    capacityOnline: row.capacityOnline,
    capacityWaitlist: row.capacityWaitlist,
    capacityBuffer: row.capacityBuffer,
    creditCost: row.creditCost,
    bookedCount: seats.attending,
    packageRule: await nameRule(db, tenantId, rule),
    attendanceCapacity: attendanceCapacity(row),
    seats,
    attendance,
    attendees,
    cancelledBookings,
    waitlist,
    waitlistEnabled: waitlistEnabled(tenantId),
    checkInState: sessionCheckInState(attendees.map(a => a.checkInState)),
    createdAt: row.createdAt,
    scheduledBy:
      row.scheduledById && row.scheduledByName
        ? { id: row.scheduledById, name: row.scheduledByName }
        : null,
    seriesId: row.seriesId,
  }
}

/**
 * A class's detail for the instructor teaching it — the admin's read without how
 * to reach its members, refused for a class the caller is not the main instructor
 * of (the ownership rule check-in and class cancellation use). `managesRosters` is their
 * Manage rosters permission, which a booking's cancel needs.
 */
export async function getOwnClassDetail(
  tenantId: string,
  id: string,
  instructorStaffId: string,
  managesRosters = false,
): Promise<ClassDetail> {
  const detail = await getClassDetail(tenantId, id, { withContact: false, mayCancel: managesRosters })
  if (detail.mainInstructorId !== instructorStaffId) {
    throw new ForbiddenError('not_your_session', { message: 'This class is not one you are teaching.' })
  }
  return detail
}

export interface PtSessionAttendee {
  id: string
  name: string
  code: string | null
  checkInState: 'pending' | 'attended' | 'no_show' | 'n_a' | null
  /** The request's client: on a manual session, the one a downgrade keeps. */
  isRequester: boolean
  /** The package their seat was paid from, as it stands now. */
  package: { id: string; name: string | null; sessionsLeft: number | null } | null
}

export interface PtSessionDetail {
  id: string
  /** Null once the member who requested it is permanently deleted. */
  ptRequestId: string | null
  /** `portal` for a manual session staff created; null with no request. */
  origin: 'member' | 'portal' | null
  /** Staff put it on, so an Admin may still cancel it once it has started. */
  cancellableAfterStart: boolean
  lifecycle: 'active' | 'cancelled'
  startsAt: Date
  endsAt: Date
  sessionType: '1on1' | '2on1'
  instructor: NamedRef | null
  mainInstructorId: string
  instructorPaySgd: number | null
  supportingInstructorIds: string[]
  supportingInstructors: (NamedRef & { paySgd: number | null })[]
  location: NamedRef | null
  room: NamedRef | null
  capacityOnline: number
  capacityWaitlist: number
  capacityBuffer: number
  clients: PtSessionAttendee[]
  /** Every booking of it, as the client list shows them: the class page's own. */
  attendance: AttendanceTable
  checkInState: SessionCheckInState
}

/** A private session the caller runs, for the instructor's session page, without how to reach its members. */
export async function getOwnPtSessionDetail(
  tenantId: string,
  id: string,
  instructorStaffId: string,
): Promise<PtSessionDetail> {
  const detail = await getPtSessionDetail(tenantId, id, { withContact: false })
  if (detail.mainInstructorId !== instructorStaffId) {
    throw new ForbiddenError('not_your_session', { message: 'This session is not one you are teaching.' })
  }
  return detail
}

export async function getPtSessionDetail(
  tenantId: string,
  id: string,
  /** `withContact`: whether the reader is given members' phones and emails (Admins). */
  reader: { withContact: boolean } = { withContact: true },
): Promise<PtSessionDetail> {
  const [row] = await db
    .select({
      id: ptSessions.id,
      ptRequestId: ptSessions.ptRequestId,
      lifecycle: ptSessions.lifecycle,
      startsAt: ptSessions.startsAt,
      endsAt: ptSessions.endsAt,
      sessionType: ptSessions.sessionType,
      capacityOnline: ptSessions.capacityOnline,
      capacityWaitlist: ptSessions.capacityWaitlist,
      capacityBuffer: ptSessions.capacityBuffer,
      instructorId: ptSessions.instructorId,
      instructorName: staffUsers.name,
      instructorPaySgd: ptSessions.instructorPaySgd,
      locationId: ptSessions.locationId,
      locationName: locations.name,
      roomId: ptSessions.roomId,
      roomName: rooms.name,
      origin: ptRequests.origin,
      requestClientId: ptRequests.clientId,
      scheduledAt: ptSessions.scheduledAt,
    })
    .from(ptSessions)
    .leftJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
    .leftJoin(locations, eq(locations.id, ptSessions.locationId))
    .leftJoin(rooms, eq(rooms.id, ptSessions.roomId))
    .leftJoin(ptRequests, eq(ptRequests.id, ptSessions.ptRequestId))
    .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, id)))
    .limit(1)
  if (!row) throw new NotFoundError('pt_session_not_found')

  const clientRows = await db
    .select({
      id: clients.id,
      name: clients.name,
      code: bookings.code,
      checkInState: bookings.checkInState,
      state: bookings.state,
      bookedAt: bookings.bookedAt,
      packageId: clientPackages.id,
      packageName: ptPackages.name,
      sessionsLeft: clientPackages.creditsOrSessionsRemaining,
    })
    .from(ptSessionClients)
    .innerJoin(clients, eq(clients.id, ptSessionClients.clientId))
    .leftJoin(
      bookings,
      and(eq(bookings.ptSessionId, id), eq(bookings.clientId, ptSessionClients.clientId)),
    )
    .leftJoin(clientPackages, eq(clientPackages.id, bookings.clientPackageId))
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .where(
      and(eq(ptSessionClients.tenantId, tenantId), eq(ptSessionClients.ptSessionId, id)),
    )

  // One seat per member (`ptSeats`): a manual session's member removed and
  // added back holds a cancelled booking and a confirmed one.
  const attendees: PtSessionAttendee[] = ptSeats(clientRows, c => c.id).map(c => ({
    id: c.id,
    name: c.name,
    code: c.code ?? null,
    checkInState: (c.checkInState as PtSessionAttendee['checkInState']) ?? null,
    isRequester: c.id === row.requestClientId,
    package: c.packageId ? { id: c.packageId, name: c.packageName, sessionsLeft: c.sessionsLeft } : null,
  }))

  const supportingRows = await db
    .select({
      instructorId: ptSessionSupportingInstructors.instructorId,
      name: staffUsers.name,
      paySgd: ptSessionSupportingInstructors.paySgd,
    })
    .from(ptSessionSupportingInstructors)
    .leftJoin(staffUsers, eq(staffUsers.id, ptSessionSupportingInstructors.instructorId))
    .where(
      and(
        eq(ptSessionSupportingInstructors.tenantId, tenantId),
        eq(ptSessionSupportingInstructors.ptSessionId, id),
      ),
    )
  const supportingInstructors = supportingRows
    .map(r => ({
      id: r.instructorId,
      name: r.name ?? 'Instructor',
      paySgd: r.paySgd == null ? null : Number(r.paySgd),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const supportingInstructorIds = supportingInstructors.map(s => s.id)

  const session = {
    kind: 'pt' as const,
    id,
    startsAt: row.startsAt,
    attendanceOpensAt: checkInOpensAt(row.startsAt, await windowMinutes(db, tenantId)),
    active: row.lifecycle === 'active',
    capacities: null,
  }
  const booked = await readRosterBookings(tenantId, [session], {
    now: clockNow(),
    timezone: await tenantTimezone(tenantId),
    // A private session is never cancelled from its list.
    mayCancel: false,
    ...reader,
  })

  return {
    id: row.id,
    ptRequestId: row.ptRequestId,
    origin: row.origin ?? null,
    cancellableAfterStart: mayBeCancelledAfterStart(row.scheduledAt, row.startsAt),
    lifecycle: row.lifecycle as PtSessionDetail['lifecycle'],
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    sessionType: row.sessionType as PtSessionDetail['sessionType'],
    instructor: row.instructorName ? { id: row.instructorId, name: row.instructorName } : null,
    mainInstructorId: row.instructorId,
    instructorPaySgd: row.instructorPaySgd == null ? null : Number(row.instructorPaySgd),
    supportingInstructorIds,
    supportingInstructors,
    location: row.locationName ? { id: row.locationId, name: row.locationName } : null,
    room: row.roomId && row.roomName ? { id: row.roomId, name: row.roomName } : null,
    capacityOnline: row.capacityOnline,
    capacityWaitlist: row.capacityWaitlist,
    capacityBuffer: row.capacityBuffer,
    clients: attendees,
    attendance: attendanceTable(booked.get(id)!),
    checkInState: sessionCheckInState(attendees.map(a => a.checkInState)),
  }
}
