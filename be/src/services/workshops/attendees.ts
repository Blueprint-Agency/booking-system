/**
 * Who is coming to a workshop: each person's name, ticket, when they bought it
 * and whether it is paid, for the Admin's workshop page and the page of an
 * Instructor who teaches it. Workshops are not checked in, and no amount is
 * read: the money is on Finance and on the customer's own page.
 */
import { and, asc, eq, gt, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { locations, rooms } from '../../db/schema/catalog'
import { clients } from '../../db/schema/identity'
import { purchases } from '../../db/schema/ledger'
import { paynowPayments } from '../../db/schema/paynow'
import { workshopDays, workshops, workshopTiers } from '../../db/schema/schedule'
import { publicObjectUrl } from '../../lib/r2'
import { ForbiddenError, NotFoundError } from '../../shared/errors'
import { toCents } from '../../shared/money'
import { readRoster } from '../schedule/roster'

export type AttendeePayment = 'paid' | 'free' | 'unpaid' | 'refunded'

export interface WorkshopAttendee {
  client: { id: string; name: string; photoKey: string | null }
  ticket: string | null
  payment: AttendeePayment
  /** Holds a place now. An unpaid sale holds none until it is paid; a refunded or cancelled one no longer does. */
  hasPlace: boolean
  /** When the place was booked; for an unpaid sale, when it was made. */
  purchasedAt: Date
}

export interface WorkshopAttendees {
  id: string
  name: string
  lifecycle: 'active' | 'cancelled'
  location: string | null
  days: { startsAt: Date; endsAt: Date; room: string | null }[]
  attendees: WorkshopAttendee[]
}

const attendeeClient = { id: clients.id, name: clients.name, photoKey: clients.photoR2Key }

/** Everyone with a place, then whoever has yet to pay, then the places given up, by name in each; a person once, by their best standing and then their latest purchase. */
function inOrder(rows: WorkshopAttendee[]): WorkshopAttendee[] {
  const rank = (a: WorkshopAttendee) => (a.hasPlace ? 0 : a.payment === 'unpaid' ? 1 : 2)
  const sorted = [...rows].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.client.name.localeCompare(b.client.name) ||
      b.purchasedAt.getTime() - a.purchasedAt.getTime(),
  )
  const seen = new Set<string>()
  return sorted.filter(a => !seen.has(a.client.id) && seen.add(a.client.id))
}

export async function getWorkshopAttendees(tenantId: string, workshopId: string): Promise<WorkshopAttendees> {
  const [workshop] = await db
    .select({ id: workshops.id, name: workshops.name, lifecycle: workshops.lifecycle, location: locations.name })
    .from(workshops)
    .leftJoin(locations, eq(locations.id, workshops.locationId))
    .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
    .limit(1)
  if (!workshop) throw new NotFoundError('workshop_not_found')

  const days = await db
    .select({ startsAt: workshopDays.startsAt, endsAt: workshopDays.endsAt, room: rooms.name })
    .from(workshopDays)
    .leftJoin(rooms, eq(rooms.id, workshopDays.roomId))
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, workshopId)))
    .orderBy(asc(workshopDays.startsAt))

  const places = await db
    .select({
      client: attendeeClient,
      ticket: workshopTiers.name,
      state: bookings.state,
      refundOutcome: bookings.refundOutcome,
      paidSgd: bookings.amountPaidSgd,
      saleStatus: purchases.status,
      purchasedAt: bookings.bookedAt,
    })
    .from(bookings)
    .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
    .leftJoin(workshopTiers, eq(workshopTiers.id, bookings.workshopTierId))
    .leftJoin(purchases, eq(purchases.id, bookings.purchaseId))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.workshopId, workshopId), eq(bookings.kind, 'workshop')))

  // A sale books its place only once it is paid in full. One part paid, or paid
  // by a PayNow transfer staff have yet to confirm, is someone meaning to come;
  // a checkout merely opened is not.
  const unpaid = await db
    .select({ client: attendeeClient, ticket: workshopTiers.name, purchasedAt: purchases.createdAt })
    .from(purchases)
    .innerJoin(clients, and(eq(clients.tenantId, purchases.tenantId), eq(clients.id, purchases.clientId)))
    .leftJoin(paynowPayments, and(eq(paynowPayments.tenantId, purchases.tenantId), eq(paynowPayments.purchaseId, purchases.id)))
    .leftJoin(
      workshopTiers,
      and(
        eq(workshopTiers.tenantId, purchases.tenantId),
        sql`${workshopTiers.id}::text = lower(${purchases.metadata}->>'workshop_tier_id')`,
      ),
    )
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.kind, 'workshop'),
        eq(purchases.status, 'open'),
        // Checkout keeps the id as the member's app sent it, capitals and all.
        sql`lower(${purchases.metadata}->>'workshop_id') = ${workshopId.toLowerCase()}`,
        or(gt(purchases.amountPaidSgd, '0'), eq(paynowPayments.status, 'submitted')),
      ),
    )

  return {
    ...workshop,
    days,
    attendees: inOrder([
      ...places.map(p => ({
        client: p.client,
        ticket: p.ticket,
        payment:
          p.refundOutcome === 'stripe_refunded' || p.saleStatus === 'refunded'
            ? ('refunded' as const)
            : toCents(p.paidSgd ?? '0') === 0
              ? ('free' as const)
              : ('paid' as const),
        hasPlace: p.state !== 'cancelled',
        purchasedAt: p.purchasedAt,
      })),
      ...unpaid.map(u => ({ ...u, payment: 'unpaid' as const, hasPlace: false })),
    ]),
  }
}

/** The same, for an Instructor: a workshop they teach, leading it or supporting. */
export async function getOwnWorkshopAttendees(
  tenantId: string,
  workshopId: string,
  instructorStaffId: string,
): Promise<WorkshopAttendees> {
  const detail = await getWorkshopAttendees(tenantId, workshopId)
  const roster = await readRoster(tenantId, { kind: 'workshop', id: workshopId })
  if (!roster.some(r => r.instructorId === instructorStaffId)) {
    throw new ForbiddenError('not_your_session', { message: 'This workshop is not one you are teaching.' })
  }
  return detail
}

/** The wire shape, the same for both: nothing in it is an amount. */
export const workshopAttendeesJson = (w: WorkshopAttendees) => ({
  id: w.id,
  name: w.name,
  lifecycle: w.lifecycle,
  location: w.location,
  days: w.days.map(d => ({ starts_at: d.startsAt.toISOString(), ends_at: d.endsAt.toISOString(), room: d.room })),
  attending: w.attendees.filter(a => a.hasPlace).length,
  attendees: w.attendees.map(a => ({
    client: { id: a.client.id, name: a.client.name, photo_url: publicObjectUrl(a.client.photoKey) },
    ticket: a.ticket,
    payment: a.payment,
    has_place: a.hasPlace,
    purchased_at: a.purchasedAt.toISOString(),
  })),
})
