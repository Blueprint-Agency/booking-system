import { Hono } from 'hono'
import { requirePermission } from '../../../middleware/require-permission'
import { bookingCancelRoutes } from '../booking-cancel'
import { bookingNoShowRoutes } from '../booking-no-show'
import { bookingStatusRoutes } from '../booking-status'

/**
 * An instructor cancels a member's booking on a class they lead, marks it a
 * no-show, changes its Status or reads its history. The factories are shared
 * with the admin mount, so the **Manage rosters** Instructor Permission
 * (be/docs/adr/0012) is applied to the cancel here, where the instructor subtree
 * mounts it, and registered before it so it runs first. A no-show is attendance,
 * like check-in, and is not gated. A change of Status is either one, so its
 * service asks for the permission on those that cancel the booking.
 */
export default new Hono()
  .use('/:id/cancel', requirePermission('manage_rosters'))
  .route('/', bookingCancelRoutes('instructor'))
  .route('/', bookingNoShowRoutes('instructor'))
  .route('/', bookingStatusRoutes('instructor'))
