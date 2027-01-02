import { Hono } from 'hono'
import { bookingCancelRoutes } from '../booking-cancel'
import { bookingNoShowRoutes } from '../booking-no-show'
import { bookingStatusRoutes } from '../booking-status'

/**
 * An instructor cancels a member's booking on a class they lead, marks it a
 * no-show, changes its Status or reads its history. No Instructor Permission
 * gates any of it (be/docs/adr/0019); that the class is theirs is the service's
 * to judge.
 */
export default new Hono()
  .route('/', bookingCancelRoutes('instructor'))
  .route('/', bookingNoShowRoutes('instructor'))
  .route('/', bookingStatusRoutes('instructor'))
