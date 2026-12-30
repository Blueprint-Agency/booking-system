/**
 * Reseating: an edit that adds online seats, or takes buffer seats away while
 * online ones are free, gives the free online seats first to the members already
 * coming to the class with no seat of its own to hold them
 * (spec-waitlist.md §2). An overbooked member, or one in a buffer seat the class
 * no longer has, fills room the new seat would otherwise offer to someone else:
 * booking, promotion and what members see as free all count online seats alone.
 *
 * Only the seat changes. What the booking spent stays spent, and nobody is told:
 * a member never sees which seat they hold.
 */
import { and, asc, eq, inArray } from 'drizzle-orm'
import { bookings } from '../../db/schema/bookings'
import type { BookingSeat } from '../../db/enums'
import type { Tx } from '../schedule/roster'
import { SEAT_HOLDING_STATES, type SeatCapacities } from './seats'

/** A booking an edit moved into an online seat, and the seat it held. */
export interface Reseat {
  bookingId: string
  from: Exclude<BookingSeat, 'online'>
}

/**
 * Fill the class's free online seats: overbooked members, then the buffer
 * holders past `capacityBuffer`, each oldest booking first. Runs under the class
 * row lock, after the new capacities are decided and before anyone is promoted.
 *
 * A ClassPass booking in an overbook seat stays: that seat is what lists its
 * class as overbooked by ClassPass (`overbookedClassPassBookings`), and only an
 * Admin settles that. Nothing reads a ClassPass booking's buffer seat, so one
 * there moves like any other.
 */
export async function reseatIntoOnline(
  tx: Tx,
  tenantId: string,
  classId: string,
  capacities: SeatCapacities,
): Promise<Reseat[]> {
  const held = await tx
    .select({ id: bookings.id, seat: bookings.seat, source: bookings.source })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.classId, classId),
        inArray(bookings.state, SEAT_HOLDING_STATES),
      ),
    )
    .orderBy(asc(bookings.bookedAt), asc(bookings.id))
    .for('update')
  const inSeat = (seat: BookingSeat) => held.filter(b => b.seat === seat)
  const buffered = inSeat('buffer')
  const free = Math.max(0, capacities.capacityOnline - inSeat('online').length)
  const moved = [
    ...inSeat('overbook').filter(b => b.source !== 'classpass'),
    ...buffered.slice(0, Math.max(0, buffered.length - capacities.capacityBuffer)),
  ].slice(0, free)
  if (moved.length === 0) return []
  await tx
    .update(bookings)
    .set({ seat: 'online' })
    .where(and(eq(bookings.tenantId, tenantId), inArray(bookings.id, moved.map(b => b.id))))
  return moved.map(b => ({ bookingId: b.id, from: b.seat as Reseat['from'] }))
}
