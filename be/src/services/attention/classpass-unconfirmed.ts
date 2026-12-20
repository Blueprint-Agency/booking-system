import { countUnconfirmedClassPassBookings } from '../classpass/bookings'
import type { BadgeOnlyCounter } from './types'

/**
 * ClassPass bookings no Admin has confirmed yet, on classes that haven't
 * ended: the ClassPass page lists them as New. They count on the ClassPass
 * sidebar badge, studio-wide like the page, and never in the bell.
 * Admins only, as the page is.
 */
export const classpassUnconfirmed: BadgeOnlyCounter = {
  badge: 'classpass',
  appliesTo: ctx => ctx.role === 'admin',
  count: ctx => countUnconfirmedClassPassBookings(ctx.tenantId),
}
