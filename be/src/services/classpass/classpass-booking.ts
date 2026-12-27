import { and, eq, isNotNull } from 'drizzle-orm'
import { bookings } from '../../db/schema/bookings'

/**
 * A booking ClassPass made. The two halves say the same thing
 * (`bookings_classpass_shape`), and the second is what finds the few such rows
 * by the index on the reservation id. The first cannot use one: Postgres does
 * not look an enum up in an index on a table with Row-Level Security
 * (be/docs/adr/0002 is the policy; `db/schema/bookings.ts` says why).
 */
export const isClassPassBooking = and(eq(bookings.source, 'classpass'), isNotNull(bookings.classpassReservationId))!
