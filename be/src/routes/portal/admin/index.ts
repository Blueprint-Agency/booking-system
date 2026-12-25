import { Hono } from 'hono'
import { requireRole } from '../../../middleware/require-role'

import locations from './locations'
import rooms from './rooms'
import entities from './entities'
import classTypes from './class-types'
import instructors from './instructors'
import policy from './policy'
import classPackages from './class-packages'
import ptPackages from './pt-packages'
import corporatePackages from './corporate-packages'
import promoCodes from './promo-codes'
import workshops from './workshops'
import merch from './merch'
import schedule from './schedule'
import ptSessions from './pt-sessions'
import corporateSessions from './corporate-sessions'
import corporateRequests from './corporate-requests'
import bookings from './bookings'
import finance from './finance'
import leave from './leave'
import checkIn from './check-in'
import clients from './clients'
import staff from './staff'
import emails from './emails'
import marketing from './marketing'
import featureFlags from './feature-flags'
import impersonate from './impersonate'
import purchases from './purchases'
import receipts from './receipts'
import settings from './settings'
import classpass from './classpass'
import paynow from './paynow'

/**
 * Role gating for the portal /admin subtree: a studio's admins run the whole
 * studio, so every surface here takes the same gate. Instructors have
 * their own subtree and are refused all of this one.
 */
const app = new Hono()
  .use('*', requireRole('admin'))

  // ── Route mounts ────────────────────────────────────────────────────────
  // Unfinished purchases: the money the studio is holding against nothing
  // granted, and the one place it can be given back.
  .route('/purchases', purchases)
  // Every Receipt in the studio, read exactly as each member reads theirs.
  .route('/receipts', receipts)
  .route('/locations', locations)
  .route('/rooms', rooms)
  // The studio's Entities: what it sells packages under.
  .route('/entities', entities)
  .route('/class-types', classTypes)
  .route('/instructors', instructors)
  .route('/policy', policy)
  .route('/class-packages', classPackages)
  .route('/pt-packages', ptPackages)
  .route('/corporate-packages', corporatePackages)
  .route('/promo-codes', promoCodes)
  .route('/workshops', workshops)
  .route('/merch', merch)
  .route('/schedule', schedule)
  .route('/pt-sessions', ptSessions)
  .route('/corporate-sessions', corporateSessions)
  .route('/corporate-requests', corporateRequests)
  .route('/bookings', bookings)
  .route('/finance', finance)
  .route('/leave', leave)
  .route('/check-in', checkIn)
  .route('/clients', clients)
  .route('/', impersonate)
  .route('/staff', staff)
  // The studio's emails, each switched on or off for the whole studio.
  .route('/emails', emails)
  .route('/marketing', marketing)
  .route('/feature-flags', featureFlags)
  // The studio's own settings: the receipt details.
  .route('/settings', settings)
  // ClassPass import: the studio's ClassPass address and what arrives at it.
  .route('/classpass', classpass)
  // PayNow paid to the studio's own QR: payments to confirm, and its settings.
  .route('/paynow', paynow)

export default app
