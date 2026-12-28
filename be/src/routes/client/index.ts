import { Hono } from 'hono'
import { clientAuth, requireActiveClient } from '../../middleware/client-auth'
import { clientImpersonation } from '../../middleware/client-impersonation'
import { audit } from '../../middleware/audit'
import { checkoutRateLimit } from '../../middleware/checkout-rate-limit'
import { signedInRateLimit } from '../../middleware/rate-limit'

import me from './me'
import catalog from './catalog'
import bookings from './bookings'
import ptSessions from './pt-sessions'
import purchases from './purchases'
import receipts from './receipts'
import billingDetails from './billing-details'
import referral from './referral'
import waitlist from './waitlist'
import approvals from './approvals'

const app = new Hono()
  .use('*', clientAuth, requireActiveClient, signedInRateLimit)
  .use('*', clientImpersonation, audit)
  .use('/checkout/*', checkoutRateLimit)
  .route('/', me)
  .route('/', catalog)
  .route('/bookings', bookings)
  .route('/pt-sessions', ptSessions)
  .route('/', purchases)
  .route('/receipts', receipts)
  .route('/billing-details', billingDetails)
  .route('/referral', referral)
  .route('/waitlist', waitlist)
  .route('/approvals', approvals)

export default app
