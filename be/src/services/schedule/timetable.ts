import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import {
  bookings,
  classes,
  classSupportingInstructors,
  classTypes,
  clients,
  corporatePackages,
  corporateSessionSupportingInstructors,
  corporateSessions,
  ptSessionClients,
  ptSessions,
  workshopDays,
  workshopInstructors,
  workshops,
} from '../../db/schema'
import { computeEventState, type EventState } from '../policy/event-state'
import { combinedInstructorIds } from './lineup'
import { supportingInstructorsByClass } from './roster'
import { bookedBySession } from '../bookings/attendance-table'
import { attendanceCapacity, countSeatsByClass, SEAT_HOLDING_STATES, seatsOf, type SeatCounts } from '../bookings/seats'
import { waitingCounts } from '../waitlist/line'
import { now as clockNow } from '../../lib/clock'

export type ScheduleKind = 'class' | 'workshop' | 'pt' | 'corporate'

export interface ScheduleEntryRow {
  kind: ScheduleKind
  id: string
  workshopId: string | null
  label: string
  /** Optional second-line context (e.g. client name for corporate entries). */
  subtitle?: string | null
  classTypeId: string | null
  /** Main instructor for the entry (null for PT entries where role does not apply). */
  mainInstructorId: string | null
  /** Supporting instructors (sorted). Empty if none. */
  supportingInstructorIds: string[]
  /** Back-compat — [main, ...supporting] for classes/workshops; [instructor] for PT. */
  instructorIds: string[]
  locationId: string | null
  roomId: string | null
  startsAt: string
  endsAt: string
  /**
   * Attendance capacity — online plus buffer seats; the waitlist is not a seat
   * (spec-waitlist.md §1). Null for corporate sessions (no capacity model).
   */
  capacity: number | null
  /** Null for corporate sessions (no attendee roster). For a class, every confirmed booking. */
  bookedCount: number | null
  /** A class's seats by kind, from `services/bookings/seats`. Null for every other kind. */
  seats: SeatCounts | null
  /** How many are in a class's waitlist; the timetable shows "+N waiting". Null for every other kind. */
  waiting: number | null
  /**
   * Members nobody has marked on a class or private session that has started: the
   * timetable says "5 to mark". Null where there is nothing to mark yet or ever,
   * and on a session its reader may not mark (`ListScheduleOptions.marksFor`).
   */
  toMark: number | null
  eventState: EventState
  dayIndex: number | null
  dayCount: number | null
  /** The Class Series a class was created by; null for anything else. */
  seriesId: string | null
  /**
   * A class's Class Type's Entity (null for a class whose type has none yet).
   * Null for every other kind: a workshop belongs to no Entity, and a private or
   * corporate session is not filed by one on the schedule.
   */
  entityId: string | null
  /** A private session's members by full name; its label has first names only. */
  members?: string[]
}

interface ListScheduleOptions {
  from?: Date
  to?: Date
  type?: ScheduleKind
  instructorId?: string
  classTypeId?: string
  locationId?: string
  /**
   * An Entity id. Narrows classes only, by their Class Type's Entity: workshops,
   * private sessions and corporate sessions stay in view under every Entity (so
   * unlike `classTypeId`, it does not switch workshops or corporate sessions off).
   * An id that is no Entity of the studio's leaves no classes. An archived
   * Entity's id is accepted: its past classes are still on the schedule.
   */
  entityId?: string
  /** An Instructor's id: `toMark` is counted only on the sessions they lead, the ones they may mark. */
  marksFor?: string
}

function firstNameOf(full: string): string {
  return full.trim().split(/\s+/)[0] ?? full
}

export async function listSchedule(
  tenantId: string,
  opts: ListScheduleOptions,
): Promise<ScheduleEntryRow[]> {
  // Every entry's event state turns on this instant: the app's clock, never the wall's.
  const now = clockNow()
  /** Whether members can be marked on it, by this reader: it has started, was not cancelled, and is theirs. */
  const markable = (s: { startsAt: Date; lifecycle: string; instructorId: string }) =>
    s.startsAt <= now && s.lifecycle === 'active' && (!opts.marksFor || s.instructorId === opts.marksFor)
  const out: ScheduleEntryRow[] = []
  const wantClass = !opts.type || opts.type === 'class'
  // Workshops no longer carry a class type, so a class-type filter excludes them entirely.
  const wantWorkshop = (!opts.type || opts.type === 'workshop') && !opts.classTypeId
  const wantPt = !opts.type || opts.type === 'pt'
  // Corporate sessions have no class type either.
  const wantCorporate = (!opts.type || opts.type === 'corporate') && !opts.classTypeId

  // ---- classes ----------------------------------------------------------------
  if (wantClass) {
    const conds = [eq(classes.tenantId, tenantId)]
    if (opts.from) conds.push(gte(classes.endsAt, opts.from))
    if (opts.to) conds.push(lt(classes.startsAt, opts.to))
    if (opts.instructorId) {
      // Match instructor as either main OR supporting.
      conds.push(
        sql`(${classes.mainInstructorId} = ${opts.instructorId} OR ${classes.id} IN (
          SELECT ${classSupportingInstructors.classId} FROM ${classSupportingInstructors}
          WHERE ${classSupportingInstructors.instructorId} = ${opts.instructorId}
        ))`,
      )
    }
    if (opts.classTypeId) conds.push(eq(classes.classTypeId, opts.classTypeId))
    if (opts.locationId) conds.push(eq(classes.locationId, opts.locationId))
    if (opts.entityId) conds.push(eq(classTypes.entityId, opts.entityId))

    const rows = await db
      .select({
        id: classes.id,
        classTypeId: classes.classTypeId,
        entityId: classTypes.entityId,
        className: classTypes.name,
        instructorId: classes.mainInstructorId,
        locationId: classes.locationId,
        roomId: classes.roomId,
        startsAt: classes.startsAt,
        endsAt: classes.endsAt,
        capacityOnline: classes.capacityOnline,
        capacityWaitlist: classes.capacityWaitlist,
        capacityBuffer: classes.capacityBuffer,
        lifecycle: classes.lifecycle,
        seriesId: classes.seriesId,
      })
      .from(classes)
      .innerJoin(classTypes, eq(classes.classTypeId, classTypes.id))
      .where(and(...conds))

    const ids = rows.map(r => r.id)
    const [seatsByClass, waitingByClass, supportingByClass, toMark] = await Promise.all([
      countSeatsByClass(db, tenantId, ids),
      waitingCounts(tenantId, ids, clockNow()),
      supportingInstructorsByClass(tenantId, ids),
      bookedBySession(tenantId, 'class', rows.filter(markable).map(r => r.id)),
    ])

    for (const r of rows) {
      const supporting = supportingByClass.get(r.id) ?? []
      const seats = seatsOf(seatsByClass, r.id)
      out.push({
        kind: 'class',
        id: r.id,
        workshopId: null,
        label: r.className,
        classTypeId: r.classTypeId,
        mainInstructorId: r.instructorId,
        supportingInstructorIds: supporting,
        instructorIds: [r.instructorId, ...supporting],
        locationId: r.locationId,
        roomId: r.roomId,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt.toISOString(),
        capacity: attendanceCapacity(r),
        bookedCount: seats.attending,
        seats,
        waiting: waitingByClass.get(r.id) ?? 0,
        toMark: markable(r) ? (toMark.get(r.id) ?? 0) : null,
        eventState: computeEventState({
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          lifecycle: r.lifecycle,
          now,
        }),
        dayIndex: null,
        dayCount: null,
        seriesId: r.seriesId,
        entityId: r.entityId ?? null,
      })
    }
  }

  // ---- workshop days ---------------------------------------------------------
  if (wantWorkshop) {
    const conds = [eq(workshopDays.tenantId, tenantId)]
    if (opts.from) conds.push(gte(workshopDays.endsAt, opts.from))
    if (opts.to) conds.push(lt(workshopDays.startsAt, opts.to))
    if (opts.locationId) conds.push(eq(workshops.locationId, opts.locationId))

    const rows = await db
      .select({
        dayId: workshopDays.id,
        workshopId: workshopDays.workshopId,
        ord: workshopDays.ord,
        roomId: workshopDays.roomId,
        startsAt: workshopDays.startsAt,
        endsAt: workshopDays.endsAt,
        capacityOnline: workshopDays.capacityOnline,
        capacityWaitlist: workshopDays.capacityWaitlist,
        capacityBuffer: workshopDays.capacityBuffer,
        wsName: workshops.name,
        wsLocationId: workshops.locationId,
        wsLifecycle: workshops.lifecycle,
      })
      .from(workshopDays)
      .innerJoin(workshops, eq(workshopDays.workshopId, workshops.id))
      .where(and(...conds))

    const workshopIds = Array.from(new Set(rows.map(r => r.workshopId)))

    const dayTotals = workshopIds.length
      ? await db
          .select({
            workshopId: workshopDays.workshopId,
            cnt: sql<number>`count(*)::int`,
          })
          .from(workshopDays)
          .where(
            and(
              eq(workshopDays.tenantId, tenantId),
              inArray(workshopDays.workshopId, workshopIds),
            ),
          )
          .groupBy(workshopDays.workshopId)
      : []
    const dayCountMap = new Map<string, number>()
    for (const r of dayTotals) dayCountMap.set(r.workshopId, Number(r.cnt))

    const instructorRows = workshopIds.length
      ? await db
          .select({
            workshopId: workshopInstructors.workshopId,
            instructorId: workshopInstructors.instructorId,
            role: workshopInstructors.role,
          })
          .from(workshopInstructors)
          .where(
            and(
              eq(workshopInstructors.tenantId, tenantId),
              inArray(workshopInstructors.workshopId, workshopIds),
            ),
          )
      : []
    const mainByWorkshop = new Map<string, string>()
    const supportingByWorkshop = new Map<string, string[]>()
    for (const r of instructorRows) {
      if (r.role === 'main') {
        mainByWorkshop.set(r.workshopId, r.instructorId)
      } else {
        const list = supportingByWorkshop.get(r.workshopId) ?? []
        list.push(r.instructorId)
        supportingByWorkshop.set(r.workshopId, list)
      }
    }
    for (const list of supportingByWorkshop.values()) list.sort()

    const wsBookings = workshopIds.length
      ? await db
          .select({ workshopId: bookings.workshopId, cnt: sql<number>`count(*)::int` })
          .from(bookings)
          .where(
            and(
              eq(bookings.tenantId, tenantId),
              inArray(bookings.workshopId, workshopIds),
              eq(bookings.state, 'confirmed'),
            ),
          )
          .groupBy(bookings.workshopId)
      : []
    const bookedByWorkshop = new Map<string, number>()
    for (const r of wsBookings) if (r.workshopId) bookedByWorkshop.set(r.workshopId, Number(r.cnt))

    for (const r of rows) {
      const main = mainByWorkshop.get(r.workshopId) ?? null
      const supporting = supportingByWorkshop.get(r.workshopId) ?? []
      const ids = combinedInstructorIds(main, supporting)
      if (opts.instructorId && !ids.includes(opts.instructorId)) continue
      out.push({
        kind: 'workshop',
        id: r.dayId,
        workshopId: r.workshopId,
        label: r.wsName,
        classTypeId: null,
        mainInstructorId: main,
        supportingInstructorIds: supporting,
        instructorIds: ids,
        locationId: r.wsLocationId,
        roomId: r.roomId,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt.toISOString(),
        capacity: attendanceCapacity(r),
        bookedCount: bookedByWorkshop.get(r.workshopId) ?? 0,
        seats: null,
        waiting: null,
        toMark: null,
        eventState: computeEventState({
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          lifecycle: r.wsLifecycle,
          now,
        }),
        dayIndex: r.ord,
        dayCount: dayCountMap.get(r.workshopId) ?? 1,
        seriesId: null,
        entityId: null,
      })
    }
  }

  // ---- pt sessions -----------------------------------------------------------
  // A cancelled one stays listed, marked by its event state, as a cancelled class does.
  if (wantPt) {
    const conds = [eq(ptSessions.tenantId, tenantId)]
    if (opts.from) conds.push(gte(ptSessions.endsAt, opts.from))
    if (opts.to) conds.push(lt(ptSessions.startsAt, opts.to))
    if (opts.instructorId) conds.push(eq(ptSessions.instructorId, opts.instructorId))
    if (opts.locationId) conds.push(eq(ptSessions.locationId, opts.locationId))

    const rows = await db
      .select({
        id: ptSessions.id,
        instructorId: ptSessions.instructorId,
        locationId: ptSessions.locationId,
        roomId: ptSessions.roomId,
        startsAt: ptSessions.startsAt,
        endsAt: ptSessions.endsAt,
        capacityOnline: ptSessions.capacityOnline,
        capacityWaitlist: ptSessions.capacityWaitlist,
        capacityBuffer: ptSessions.capacityBuffer,
        lifecycle: ptSessions.lifecycle,
      })
      .from(ptSessions)
      .where(and(...conds))

    const ids = rows.map(r => r.id)
    const clientLinks = ids.length
      ? await db
          .select({
            ptSessionId: ptSessionClients.ptSessionId,
            name: clients.name,
          })
          .from(ptSessionClients)
          .innerJoin(clients, eq(ptSessionClients.clientId, clients.id))
          .where(
            and(
              eq(ptSessionClients.tenantId, tenantId),
              anyOf(ptSessionClients.ptSessionId, ids),
            ),
          )
      : []
    // The seats still held, as a class counts its own: a cancelled session reads
    // 0 of its places, a 2on1 whose partner left reads 1 of 2, and one whose
    // partner never came still reads 2.
    // The names above stay as the session was made, so its label still says who
    // it was for.
    const bookedRows = ids.length
      ? await db
          .select({ ptSessionId: bookings.ptSessionId, cnt: sql<number>`count(*)::int` })
          .from(bookings)
          .where(
            and(
              eq(bookings.tenantId, tenantId),
              anyOf(bookings.ptSessionId, ids),
              inArray(bookings.state, SEAT_HOLDING_STATES),
            ),
          )
          .groupBy(bookings.ptSessionId)
      : []
    const heldBySession = new Map(bookedRows.map(r => [r.ptSessionId, r.cnt]))
    const toMark = await bookedBySession(tenantId, 'pt', rows.filter(markable).map(r => r.id))
    const namesBySession = new Map<string, string[]>()
    for (const r of clientLinks) {
      const list = namesBySession.get(r.ptSessionId) ?? []
      list.push(r.name)
      namesBySession.set(r.ptSessionId, list)
    }

    for (const r of rows) {
      const names = namesBySession.get(r.id) ?? []
      out.push({
        kind: 'pt',
        entityId: null,
        id: r.id,
        workshopId: null,
        label: `Private · ${names.map(firstNameOf).join(' + ') || 'Unknown'}`,
        members: names,
        classTypeId: null,
        mainInstructorId: null,
        supportingInstructorIds: [],
        instructorIds: [r.instructorId],
        locationId: r.locationId,
        roomId: r.roomId,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt.toISOString(),
        capacity: attendanceCapacity(r),
        bookedCount: heldBySession.get(r.id) ?? 0,
        seats: null,
        waiting: null,
        toMark: markable(r) ? (toMark.get(r.id) ?? 0) : null,
        eventState: computeEventState({
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          lifecycle: r.lifecycle,
          now,
        }),
        dayIndex: null,
        dayCount: null,
        seriesId: null,
      })
    }
  }

  // ---- corporate sessions ----------------------------------------------------
  if (wantCorporate) {
    const conds = [eq(corporateSessions.tenantId, tenantId)]
    if (opts.from) conds.push(gte(corporateSessions.endsAt, opts.from))
    if (opts.to) conds.push(lt(corporateSessions.startsAt, opts.to))
    if (opts.locationId) conds.push(eq(corporateSessions.locationId, opts.locationId))
    if (opts.instructorId) {
      // Match instructor as either main OR supporting.
      conds.push(
        sql`(${corporateSessions.mainInstructorId} = ${opts.instructorId} OR ${corporateSessions.id} IN (
          SELECT ${corporateSessionSupportingInstructors.corporateSessionId} FROM ${corporateSessionSupportingInstructors}
          WHERE ${corporateSessionSupportingInstructors.instructorId} = ${opts.instructorId}
        ))`,
      )
    }

    const rows = await db
      .select({
        id: corporateSessions.id,
        corporatePackageId: corporateSessions.corporatePackageId,
        packageName: corporatePackages.name,
        clientName: corporateSessions.clientName,
        mainInstructorId: corporateSessions.mainInstructorId,
        locationId: corporateSessions.locationId,
        roomId: corporateSessions.roomId,
        startsAt: corporateSessions.startsAt,
        endsAt: corporateSessions.endsAt,
        lifecycle: corporateSessions.lifecycle,
      })
      .from(corporateSessions)
      .innerJoin(
        corporatePackages,
        eq(corporatePackages.id, corporateSessions.corporatePackageId),
      )
      .where(and(...conds))

    const ids = rows.map(r => r.id)
    const supportingBySession = new Map<string, string[]>()
    if (ids.length) {
      const supportingRows = await db
        .select({
          corporateSessionId: corporateSessionSupportingInstructors.corporateSessionId,
          instructorId: corporateSessionSupportingInstructors.instructorId,
        })
        .from(corporateSessionSupportingInstructors)
        .where(
          and(
            eq(corporateSessionSupportingInstructors.tenantId, tenantId),
            inArray(corporateSessionSupportingInstructors.corporateSessionId, ids),
          ),
        )
      for (const r of supportingRows) {
        const list = supportingBySession.get(r.corporateSessionId) ?? []
        list.push(r.instructorId)
        supportingBySession.set(r.corporateSessionId, list)
      }
      for (const list of supportingBySession.values()) list.sort()
    }

    for (const r of rows) {
      const supporting = supportingBySession.get(r.id) ?? []
      out.push({
        kind: 'corporate',
        entityId: null,
        id: r.id,
        workshopId: null,
        label: r.packageName,
        subtitle: r.clientName,
        classTypeId: null,
        mainInstructorId: r.mainInstructorId,
        supportingInstructorIds: supporting,
        instructorIds: combinedInstructorIds(r.mainInstructorId, supporting),
        locationId: r.locationId,
        roomId: r.roomId,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt.toISOString(),
        capacity: null,
        bookedCount: null,
        seats: null,
        waiting: null,
        toMark: null,
        eventState: computeEventState({
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          lifecycle: r.lifecycle,
          now,
        }),
        dayIndex: null,
        dayCount: null,
        seriesId: null,
      })
    }
  }

  out.sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  return out
}
