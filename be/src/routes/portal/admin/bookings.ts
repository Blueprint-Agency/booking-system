import { Hono } from 'hono'
import { bookingCancelRoutes } from '../booking-cancel'
import { bookingNoShowRoutes } from '../booking-no-show'

export default new Hono().route('/', bookingCancelRoutes('admin')).route('/', bookingNoShowRoutes('admin'))
