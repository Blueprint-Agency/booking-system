import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db'
import { bookings, classes, classTypes, clients, locations, staffUsers, waitlistEntries } from '../../db/schema'
import type { BookingSeat, BookingState, checkinStateEnum, WaitlistStatus } from '../../db/enums'
import { now as clockNow } from '../../lib/clock'
import { listForClasses } from '../waitlist/line'
import { isClassPassBooking } from './classpass-booking'

type CheckinState = (typeof checkinStateEnum.enumValues)[number]

/**
 * The ClassPass bookings themselves, as the ClassPass page lists them, and an
 * Admin confirming they have seen them.
 *
 * The import books a ClassPass member straight onto the class (the seat is
 * held, the member can walk in). Until an Admin confirms it, a booking that is
 * still on a class that hasn't ended is New: listed first on the page and
 * counted on the ClassPass sidebar badge, never in the bell. A booking an
 * Admin made from ClassPass review is confirmed by them as they book it.
 */

export type ClassPassBookingRange = 'upcoming' | 'past'

/** A ClassPass waiting entry as the page shows it; a started class's `waiting` entry reads `expired`. */
export type ClassPassWaitlistState = {
  status: Exclude<WaitlistStatus, 'promoted'>
  /** 1-based place in the class's live line while `waiting`; null otherwise. */
  position: number | null
}

/**
 * A row of the page: a ClassPass booking (`booking`), or a ClassPass waiting
 * entry that never became one (`waitlist`) — a promoted entry is listed as the
 * booking it made. On a waitlist row `id` is the entry's, and a booking's own
 * fields are null.
 */
export type ClassPassBookingRow = {
  kind: 'booking' | 'waitlist'
  id: string
  bookingId: string | null
  reservationId: string | null
  client: { id: string; name: string; email: string | null }
  class: { id: string; name: string; startsAt: Date; endsAt: Date; locationName: string | null }
  state: BookingState | null
  checkInState: CheckinState | null
  seat: BookingSeat | null
  bookedAt: Date | null
  confirmedAt: Date | null
  confirmedBy: string | null
  waitlist: ClassPassWaitlistState | null
}

/** How far back Past looks: the same week the roster check reads. */
const PAST_DAYS = 7

const confirmer = alias(staffUsers, 'classpass_confirmer')

/** On a class at `locationId`; any class with none given. */
const classAt = (locationId: string | undefined) => (locationId ? eq(classes.locationId, locationId) : undefined)

/** A ClassPass booking New on the page: live, unconfirmed, on a class that hasn't ended. */
function unconfirmedWhere(tenantId: string, locationId: string | undefined) {
  return and(
    eq(bookings.tenantId, tenantId),
    classAt(locationId),
    isClassPassBooking,
    eq(bookings.state, 'confirmed'),
    isNull(bookings.classpassConfirmedAt),
    gt(classes.endsAt, clockNow()),
  )
}

const LIMIT = 500

/**
 * The studio's ClassPass bookings: `upcoming` on classes that haven't ended,
 * soonest first; `past` on classes that ended in the last week, latest first.
 * Cancelled ones are listed too, so staff can see a member cancelled on ClassPass.
 *
 * With them, in the same order, the ClassPass waiting entries that never got a
 * seat: `upcoming` those still waiting, `past` every one on a class that ended
 * in the last week, however it left the line.
 *
 * With `locationId`, only those on classes at that location.
 */
export async function listClassPassBookings(
  tenantId: string,
  range: ClassPassBookingRange,
  locationId?: string,
): Promise<ClassPassBookingRow[]> {
  const now = clockNow()
  const upcoming = range === 'upcoming'
  const when = and(
    classAt(locationId),
    ...(upcoming
      ? [gt(classes.endsAt, now)]
      : [lte(classes.endsAt, now), gt(classes.endsAt, new Date(now.getTime() - PAST_DAYS * 24 * 60 * 60 * 1000))]),
  )
  const booked = await listBookingRows(tenantId, when, upcoming)
  const waiting = await listWaitlistRows(tenantId, when, upcoming, now)
  // Within a start: those with a seat first, by name, then the line in its order.
  const place = (r: ClassPassBookingRow) => (r.kind === 'booking' ? 0 : (r.waitlist?.position ?? Number.MAX_SAFE_INTEGER))
  const byStart = (a: ClassPassBookingRow, b: ClassPassBookingRow) =>
    (upcoming ? 1 : -1) * (a.class.startsAt.getTime() - b.class.startsAt.getTime()) ||
    place(a) - place(b) ||
    a.client.name.localeCompare(b.client.name)
  return [...booked, ...waiting].sort(byStart).slice(0, LIMIT)
}

async function listBookingRows(tenantId: string, when: SQL | undefined, upcoming: boolean): Promise<ClassPassBookingRow[]> {
  const rows = await db
    .select({
      bookingId: bookings.id,
      reservationId: bookings.classpassReservationId,
      clientId: clients.id,
      clientName: clients.name,
      clientEmail: clients.email,
      classId: classes.id,
      className: classTypes.name,
      startsAt: classes.startsAt,
      endsAt: classes.endsAt,
      locationName: locations.name,
      state: bookings.state,
      checkInState: bookings.checkInState,
      seat: bookings.seat,
      bookedAt: bookings.bookedAt,
      confirmedAt: bookings.classpassConfirmedAt,
      confirmedBy: confirmer.name,
    })
    .from(bookings)
    .innerJoin(classes, eq(classes.id, bookings.classId))
    .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
    .innerJoin(clients, eq(clients.id, bookings.clientId))
    .leftJoin(locations, eq(locations.id, classes.locationId))
    .leftJoin(confirmer, eq(confirmer.id, bookings.classpassConfirmedByStaffId))
    .where(and(eq(bookings.tenantId, tenantId), isClassPassBooking, when))
    .orderBy(upcoming ? asc(classes.startsAt) : desc(classes.startsAt), asc(clients.name))
    .limit(LIMIT)
  return rows.map(r => ({
    kind: 'booking',
    id: r.bookingId,
    bookingId: r.bookingId,
    reservationId: r.reservationId,
    client: { id: r.clientId, name: r.clientName, email: r.clientEmail },
    class: { id: r.classId, name: r.className, startsAt: r.startsAt, endsAt: r.endsAt, locationName: r.locationName },
    state: r.state,
    checkInState: r.checkInState,
    seat: r.seat,
    bookedAt: r.bookedAt,
    confirmedAt: r.confirmedAt,
    confirmedBy: r.confirmedBy,
    waitlist: null,
  }))
}

/** The ClassPass waiting entries that never became a booking, on classes in the range. */
async function listWaitlistRows(
  tenantId: string,
  when: SQL | undefined,
  upcoming: boolean,
  now: Date,
): Promise<ClassPassBookingRow[]> {
  const rows = await db
    .select({
      entryId: waitlistEntries.id,
      reservationId: waitlistEntries.classpassReservationId,
      status: waitlistEntries.status,
      clientId: clients.id,
      clientName: clients.name,
      clientEmail: clients.email,
      classId: classes.id,
      className: classTypes.name,
      startsAt: classes.startsAt,
      endsAt: classes.endsAt,
      locationName: locations.name,
    })
    .from(waitlistEntries)
    .innerJoin(classes, eq(classes.id, waitlistEntries.classId))
    .innerJoin(classTypes, eq(classTypes.id, classes.classTypeId))
    .innerJoin(clients, eq(clients.id, waitlistEntries.clientId))
    .leftJoin(locations, eq(locations.id, classes.locationId))
    .where(
      and(
        eq(waitlistEntries.tenantId, tenantId),
        isNotNull(waitlistEntries.classpassReservationId),
        // A promoted entry is listed as the booking it made.
        upcoming ? eq(waitlistEntries.status, 'waiting') : ne(waitlistEntries.status, 'promoted'),
        when,
      ),
    )
    .orderBy(upcoming ? asc(classes.startsAt) : desc(classes.startsAt), asc(clients.name))
    .limit(LIMIT)
  const lines = await listForClasses(
    tenantId,
    [...new Set(rows.map(r => r.classId))],
    now,
  )
  return rows.map(r => {
    const position = lines.get(r.classId)?.find(e => e.id === r.entryId)?.position ?? null
    // A `waiting` entry on a class that has started is past its line: expired,
    // whether or not the sweep has reached it yet.
    const status = r.status === 'waiting' && position === null ? 'expired' : r.status
    return {
      kind: 'waitlist',
      id: r.entryId,
      bookingId: null,
      reservationId: r.reservationId,
      client: { id: r.clientId, name: r.clientName, email: r.clientEmail },
      class: { id: r.classId, name: r.className, startsAt: r.startsAt, endsAt: r.endsAt, locationName: r.locationName },
      state: null,
      checkInState: null,
      seat: null,
      bookedAt: null,
      confirmedAt: null,
      confirmedBy: null,
      waitlist: { status: status as ClassPassWaitlistState['status'], position: status === 'waiting' ? position : null },
    }
  })
}

/** How many ClassPass bookings are New, at one location when given: the ClassPass sidebar badge's share. */
export async function countUnconfirmedClassPassBookings(tenantId: string, locationId?: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(bookings)
    .innerJoin(classes, eq(classes.id, bookings.classId))
    .where(unconfirmedWhere(tenantId, locationId))
  return Number(row?.n ?? 0)
}

/**
 * Confirms the named ClassPass bookings in `staffId`'s name. Only this studio's
 * ClassPass bookings not yet confirmed change; another booking, one already
 * confirmed or another studio's is left as it is, so confirming twice is
 * harmless. Returns how many it confirmed.
 */
export async function confirmClassPassBookings(tenantId: string, bookingIds: string[], staffId: string): Promise<number> {
  if (bookingIds.length === 0) return 0
  const done = await db
    .update(bookings)
    .set({ classpassConfirmedAt: sql`now()`, classpassConfirmedByStaffId: staffId })
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.source, 'classpass'),
        isNull(bookings.classpassConfirmedAt),
        inArray(bookings.id, bookingIds),
      ),
    )
    .returning({ id: bookings.id })
  return done.length
}
