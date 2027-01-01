import { and, eq, inArray } from 'drizzle-orm'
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
  cancellations,
  checkIns,
  clientPackages,
  classPackages,
  ptPackages,
  ptRequests,
  purchases,
  waitlistEntries,
} from '../../db/schema'
import type { BookingSeat, BookingSource, ClassDifficulty, ClientPackageKind } from '../../db/enums'
import { ForbiddenError, NotFoundError } from '../../shared/errors'
import { ptSeats, sessionCheckInState, type SessionCheckInState } from '../bookings/session-check-in'
import { attendanceCapacity, countSeats, type SeatCounts } from '../bookings/seats'
import { waitlistEnabled } from '../waitlist/line'
import { waitlistPanel, type WaitlistPanelRow } from '../waitlist/staff'
import { packageEndedBy } from '../bookings/refund-outcome'
import { staffCancelPreview,type StaffCancelPreview } from '../bookings/staff-cancel-preview'
import { cancellationRecord, summarizeCancellation, type CancellationSummary } from '../bookings/cancellation-summary'
import {
  rosterContact,
  rosterContactColumns,
  rosterPackage,
  rosterPackageColumns,
  rosterPackageJoins,
  type RosterContact,
  type RosterPackage,
} from '../bookings/roster-member'
import { classCancelWindow } from '../policy/cancel-window'
import { tenantTimezone } from '../tenants/tenants'
import { now as clockNow } from '../../lib/clock'
import { publicObjectUrl } from '../../lib/r2'
import { nameRule, readClassRule, type NamedPackageRule } from './package-rules'

export interface NamedRef {
  id: string
  name: string
}

export interface ClassAttendee {
  bookingId: string
  client: NamedRef & { photo_url: string | null }
  /** How to reach them. For Admins only: the Instructor's read leaves it out. */
  contact: RosterContact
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

export async function getClassDetail(tenantId: string, id: string): Promise<ClassDetail> {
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

  // Roster (admin-restructure.md §10): the confirmed attendees and the no-shows.
  // A no-show is a decision on the roster, not a departure from it — leaving it
  // off would hide the row it was made on.
  const attendeeRows = await db
    .select({
      bookingId: bookings.id,
      clientId: bookings.clientId,
      clientName: clients.name,
      clientPhotoKey: clients.photoR2Key,
      contact: rosterContactColumns,
      package: rosterPackageColumns,
      creditsUsed: bookings.creditsOrSessionsUsed,
      state: bookings.state,
      checkInState: bookings.checkInState,
      code: bookings.code,
      seat: bookings.seat,
      source: bookings.source,
      classMovedAt: bookings.classMovedAt,
      promotedEntryId: waitlistEntries.id,
    })
    .from(bookings)
    .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
    .leftJoin(clientPackages, rosterPackageJoins.clientPackages)
    .leftJoin(classPackages, rosterPackageJoins.classPackages)
    .leftJoin(ptPackages, rosterPackageJoins.ptPackages)
    .leftJoin(purchases, rosterPackageJoins.purchases)
    .leftJoin(
      waitlistEntries,
      and(eq(waitlistEntries.tenantId, bookings.tenantId), eq(waitlistEntries.bookingId, bookings.id)),
    )
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.classId, id),
        inArray(bookings.state, ['confirmed', 'no_show']),
      ),
    )
    .orderBy(bookings.bookedAt)
  const windowHours = await classCancelWindow(tenantId)
  const timezone = await tenantTimezone(tenantId)
  const now = clockNow()
  const attendees: ClassAttendee[] = attendeeRows.map(r => {
    const checkInState = r.checkInState as ClassAttendee['checkInState']
    return {
      bookingId: r.bookingId,
      client: { id: r.clientId, name: r.clientName ?? 'Member', photo_url: publicObjectUrl(r.clientPhotoKey) },
      contact: rosterContact(r.contact),
      packageKind: r.package.kind,
      package: rosterPackage(r.package, timezone, now),
      creditsUsed: r.creditsUsed ?? 0,
      checkInState,
      code: r.code,
      seat: r.seat,
      source: r.source,
      promotedFromWaitlist: r.promotedEntryId !== null,
      cancelPreview: staffCancelPreview(
        {
          kind: 'class',
          state: r.state as 'confirmed' | 'no_show',
          checkInState,
          creditsUsed: r.creditsUsed,
          packageName: r.package.classPackageName,
          packageKind: r.package.kind,
          startsAt: row.startsAt,
          classMoved: r.classMovedAt !== null,
        },
        windowHours,
        now,
      ),
    }
  })

  const cancelledBookings = await classCancelledBookings(tenantId, id)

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

/** The class's cancelled bookings, each with the shared summary of its cancellation. */
async function classCancelledBookings(tenantId: string, classId: string): Promise<ClassCancelledBooking[]> {
  const rows = await db
    .select({
      bookingId: bookings.id,
      clientId: bookings.clientId,
      clientName: clients.name,
      creditsUsed: bookings.creditsOrSessionsUsed,
      refundOutcome: bookings.refundOutcome,
      bookingCancelledAt: bookings.cancelledAt,
      classMovedAt: bookings.classMovedAt,
      source: cancellations.source,
      wasWithinWindow: cancellations.wasWithinWindow,
      wasWithinCap: cancellations.wasWithinCap,
      cancelledAt: cancellations.cancelledAt,
      staffName: staffUsers.name,
      checkedInAt: checkIns.checkedInAt,
      packageExpiresAt: clientPackages.expiresAt,
    })
    .from(bookings)
    .innerJoin(clients, eq(clients.id, bookings.clientId))
    .leftJoin(clientPackages, and(eq(clientPackages.tenantId, bookings.tenantId), eq(clientPackages.id, bookings.clientPackageId)))
    .leftJoin(checkIns, and(eq(checkIns.tenantId, bookings.tenantId), eq(checkIns.bookingId, bookings.id)))
    .leftJoin(cancellations, and(eq(cancellations.tenantId, bookings.tenantId), eq(cancellations.bookingId, bookings.id)))
    .leftJoin(staffUsers, and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, cancellations.cancelledByStaffId)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.classId, classId), eq(bookings.state, 'cancelled')))
  return rows
    .map(r => ({
      bookingId: r.bookingId,
      client: { id: r.clientId, name: r.clientName ?? 'Member' },
      creditsUsed: r.creditsUsed ?? 0,
      checkedInAt: r.checkedInAt,
      cancellation: summarizeCancellation({
        kind: 'class',
        refundOutcome: r.refundOutcome,
        creditsUsed: r.creditsUsed ?? 0,
        packageEnded: packageEndedBy(r.packageExpiresAt, r.bookingCancelledAt),
        bookingCancelledAt: r.bookingCancelledAt,
        record: cancellationRecord(r),
      }),
    }))
    .sort((a, b) => (b.cancellation.cancelledAt?.getTime() ?? 0) - (a.cancellation.cancelledAt?.getTime() ?? 0))
}

/**
 * A class's detail for the instructor teaching it — the same read as the
 * admin's, refused for a class the caller is not the main instructor of (the
 * ownership rule check-in and class cancellation use).
 */
export async function getOwnClassDetail(
  tenantId: string,
  id: string,
  instructorStaffId: string,
): Promise<ClassDetail> {
  const detail = await getClassDetail(tenantId, id)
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
  checkInState: SessionCheckInState
}

/** A private session the caller runs, for the instructor's session page. */
export async function getOwnPtSessionDetail(
  tenantId: string,
  id: string,
  instructorStaffId: string,
): Promise<PtSessionDetail> {
  const detail = await getPtSessionDetail(tenantId, id)
  if (detail.mainInstructorId !== instructorStaffId) {
    throw new ForbiddenError('not_your_session', { message: 'This session is not one you are teaching.' })
  }
  return detail
}

export async function getPtSessionDetail(
  tenantId: string,
  id: string,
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

  return {
    id: row.id,
    ptRequestId: row.ptRequestId,
    origin: row.origin ?? null,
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
    checkInState: sessionCheckInState(attendees.map(a => a.checkInState)),
  }
}
