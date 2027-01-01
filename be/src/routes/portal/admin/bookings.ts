import { Hono } from 'hono'
import { bookingCancelRoutes } from '../booking-cancel'
import { bookingNoShowRoutes } from '../booking-no-show'
import { bookingStatusRoutes } from '../booking-status'
import bookingPackage from './booking-package'

export default new Hono()
  .route('/', bookingCancelRoutes('admin'))
  .route('/', bookingNoShowRoutes('admin'))
  .route('/', bookingStatusRoutes('admin'))
  .route('/', bookingPackage)
