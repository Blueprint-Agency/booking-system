/**
 * Seats: the one place a class's held seats are counted for capacity
 * (spec-waitlist.md §2). A confirmed booking holds its seat, and so does a
 * no-show: the class ran with the seat kept for them (be/CONTEXT.md § Untouched).
 *
 * A class has `capacity_online` seats members book themselves and
 * `capacity_buffer` seats only staff fill; **attendance capacity** is their sum.
 * `capacity_waitlist` is not a seat. Each booking records which seat it holds
 * (`bookings.seat`), so "how full is this class" is a count by seat, never a
 * count of every held row against one number.
 *
 * `countSeats` / `countSeatsByClass` read; `seatFor` decides, purely, which seat
 * a new booking takes. The booking service, the member catalogue, the portal
 * timetable and the session detail all come through here, so none of them can
 * disagree about what "full" means.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import { bookings } from '../../db/schema/bookings'
import type { BookingSeat } from '../../db/enums'
import type { Tx } from '../schedule/roster'

export interface SeatCounts {
  onlineUsed: number
  bufferUsed: number
  overbookUsed: number
  /** Every booking holding a seat, no-shows included: the roster's own length. */
  attending: number
}

export interface SeatCapacities {
  capacityOnline: number
  capacityBuffer: number
}

/** Who is asking for the seat. A member books themselves; staff book a member. */
export type SeatRole = 'member' | 'admin' | 'instructor'

type SeatDecision = { ok: true; seat: BookingSeat } | { ok: false; refusal: 'class_full' }

export const EMPTY_SEATS: Readonly<SeatCounts> = { onlineUsed: 0, bufferUsed: 0, overbookUsed: 0, attending: 0 }

/**
 * The seat a new booking takes, or why there is none.
 *
 * - A member takes an online seat while one is free, and nothing else.
 * - Staff, booking a member ("Add member") or adding one from the waitlist
 *   ("Add to class"), take a free online seat first, even with members waiting:
 *   a staff booking in an online seat is an ordinary online booking. With the
 *   online seats gone they take a buffer seat, so the buffer stays the studio's
 *   reserve for a full class.
 * - With online and buffer full, an admin who said `overbook` gets an overbook
 *   seat. An instructor never overbooks.
 */
export function seatFor(
  counts: SeatCounts,
  capacities: SeatCapacities,
  role: SeatRole,
  overbook: boolean,
): SeatDecision {
  if (counts.onlineUsed < capacities.capacityOnline) return { ok: true, seat: 'online' }
  if (role === 'member') return { ok: false, refusal: 'class_full' }
  if (counts.bufferUsed < capacities.capacityBuffer) return { ok: true, seat: 'buffer' }
  if (role === 'admin' && overbook) return { ok: true, seat: 'overbook' }
  return { ok: false, refusal: 'class_full' }
}

/** Online seats a member can still book. The member catalogue's `spots_left`. */
export function spotsLeft(counts: SeatCounts, capacities: Pick<SeatCapacities, 'capacityOnline'>): number {
  return Math.max(0, capacities.capacityOnline - counts.onlineUsed)
}

/** The most people the roster holds without an overbook. The waitlist is not a seat. */
export function attendanceCapacity(capacities: SeatCapacities): number {
  return capacities.capacityOnline + capacities.capacityBuffer
}

type Reader = typeof db | Tx

/** The booking states that hold a seat, on a class or a private session. */
export const SEAT_HOLDING_STATES = ['confirmed', 'no_show'] as const

/**
 * The bookings a cancelled, moved or ended session owes something to. Once it
 * has started a No-show is settled, its credit spent. Before that nobody has
 * missed anything: staff may mark one early, and it is a booking like another.
 */
export const owedStates = (startsAt: Date, now: Date) => (now < startsAt ? SEAT_HOLDING_STATES : (['confirmed'] as const))

/** Seat counts for many classes at once; a class with no bookings reads all zeros. */
export async function countSeatsByClass(
  reader: Reader,
  tenantId: string,
  classIds: string[],
): Promise<Map<string, SeatCounts>> {
  const out = new Map<string, SeatCounts>()
  if (classIds.length === 0) return out
  const rows = await reader
    .select({
      classId: bookings.classId,
      online: sql<number>`count(*) filter (where ${bookings.seat} = 'online')::int`,
      buffer: sql<number>`count(*) filter (where ${bookings.seat} = 'buffer')::int`,
      overbook: sql<number>`count(*) filter (where ${bookings.seat} = 'overbook')::int`,
      attending: sql<number>`count(*)::int`,
    })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        anyOf(bookings.classId, classIds),
        inArray(bookings.state, SEAT_HOLDING_STATES),
      ),
    )
    .groupBy(bookings.classId)
  for (const r of rows) {
    if (!r.classId) continue
    out.set(r.classId, {
      onlineUsed: Number(r.online),
      bufferUsed: Number(r.buffer),
      overbookUsed: Number(r.overbook),
      attending: Number(r.attending),
    })
  }
  return out
}

/** Seat counts for one class. Pass the transaction that holds the class row lock when deciding a seat. */
export async function countSeats(reader: Reader, tenantId: string, classId: string): Promise<SeatCounts> {
  return (await countSeatsByClass(reader, tenantId, [classId])).get(classId) ?? { ...EMPTY_SEATS }
}

/** Seat counts for `id`, or zeros. For the list reads, which hold a map. */
export function seatsOf(map: Map<string, SeatCounts>, id: string): SeatCounts {
  return map.get(id) ?? { ...EMPTY_SEATS }
}
