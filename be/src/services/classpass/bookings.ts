import { and, asc, count, desc, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db'
import { bookings, classes, classTypes, clients, locations, staffUsers } from '../../db/schema'
import type { BookingSeat, BookingState, checkinStateEnum } from '../../db/enums'
import { now as clockNow } from '../../lib/clock'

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

export type ClassPassBookingRow = {
  bookingId: string
  client: { id: string; name: string; email: string | null }
  class: { id: string; name: string; startsAt: Date; endsAt: Date; locationName: string | null }
  state: BookingState
  checkInState: CheckinState
  seat: BookingSeat
  bookedAt: Date
  confirmedAt: Date | null
  confirmedBy: string | null
}

/** How far back Past looks: the same week the roster check reads. */
const PAST_DAYS = 7

const confirmer = alias(staffUsers, 'classpass_confirmer')

/** A ClassPass booking New on the page: live, unconfirmed, on a class that hasn't ended. */
function unconfirmedWhere(tenantId: string) {
  return and(
    eq(bookings.tenantId, tenantId),
    eq(bookings.source, 'classpass'),
    eq(bookings.state, 'confirmed'),
    isNull(bookings.classpassConfirmedAt),
    gt(classes.endsAt, clockNow()),
  )
}

/**
 * The studio's ClassPass bookings: `upcoming` on classes that haven't ended,
 * soonest first; `past` on classes that ended in the last week, latest first.
 * Cancelled ones are listed too, so staff can see a member cancelled on ClassPass.
 */
export async function listClassPassBookings(
  tenantId: string,
  range: ClassPassBookingRange,
): Promise<ClassPassBookingRow[]> {
  const now = clockNow()
  const when =
    range === 'upcoming'
      ? gt(classes.endsAt, now)
      : and(lte(classes.endsAt, now), gt(classes.endsAt, new Date(now.getTime() - PAST_DAYS * 24 * 60 * 60 * 1000)))
  const rows = await db
    .select({
      bookingId: bookings.id,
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
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.source, 'classpass'), when))
    .orderBy(
      range === 'upcoming' ? asc(classes.startsAt) : desc(classes.startsAt),
      asc(clients.name),
    )
    .limit(500)
  return rows.map(r => ({
    bookingId: r.bookingId,
    client: { id: r.clientId, name: r.clientName, email: r.clientEmail },
    class: { id: r.classId, name: r.className, startsAt: r.startsAt, endsAt: r.endsAt, locationName: r.locationName },
    state: r.state,
    checkInState: r.checkInState,
    seat: r.seat,
    bookedAt: r.bookedAt,
    confirmedAt: r.confirmedAt,
    confirmedBy: r.confirmedBy,
  }))
}

/** How many ClassPass bookings are New: the ClassPass sidebar badge's share. */
export async function countUnconfirmedClassPassBookings(tenantId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(bookings)
    .innerJoin(classes, eq(classes.id, bookings.classId))
    .where(unconfirmedWhere(tenantId))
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
