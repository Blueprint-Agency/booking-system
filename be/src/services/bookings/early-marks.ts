/**
 * Marks staff made before they could be true: a No-show on a session that has
 * not started, or Attended before its attendance opens (`./check-in-window.ts`).
 * Staff may make either at any time (`./status.ts`), so what the studio does to a
 * booking still to come, a Refund's Void, a Package rule change, ClassPass's own
 * cancel, deleting the member, does to one marked early as to one that is Booked.
 *
 * Attended once the doors are open is not early: the member is in the room.
 */
import { and, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { bookings } from '../../db/schema/bookings'

/** `startsAt` is the session's start, `minutesBefore` the studio's Check-in Window (`windowMinutes`). */
export function markedEarly(startsAt: SQLWrapper, now: Date, minutesBefore: number): SQL<boolean> {
  const at = sql`${now.toISOString()}::timestamptz`
  return sql<boolean>`coalesce(${or(
    and(eq(bookings.state, 'no_show'), sql`${startsAt} > ${at}`),
    and(eq(bookings.checkInState, 'attended'), sql`${startsAt} - make_interval(mins => ${minutesBefore}::int) > ${at}`),
  )}, false)`
}
