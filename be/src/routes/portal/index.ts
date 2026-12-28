import { Hono } from 'hono'
import { staffAuth } from '../../middleware/staff-auth'
import { requireActiveStaff } from '../../middleware/require-active'
import { signedInRateLimit } from '../../middleware/rate-limit'
import { impersonate } from '../../middleware/impersonate'
import { audit } from '../../middleware/audit'

import auth from './auth'
import leaveCalendar from './leave-calendar'
import leave from './leave'
import profile from './profile'
import attention from './attention'
import admin from './admin'
import instructor from './instructor'

/**
 * Portal mount tree:
 *
 *   /api/v1/portal/auth/*    — staff session + active gate only (no role gate)
 *   /api/v1/portal/leave-calendar — same: every staff member sees who is away
 *   /api/v1/portal/leave/*   — same: every staff member files their own leave
 *   /api/v1/portal/profile/* — same: every staff member sets their own picture
 *   /api/v1/portal/attention/* — same: the bell's counts and panel, per role and permission
 *   /api/v1/portal/admin/*   — auth + active + admin role
 *   /api/v1/portal/instructor/* — auth + active + instructor/admin role
 *
 * All branches share staffAuth + requireActiveStaff. Impersonate + audit
 * apply to the branches that write (auth/me and the calendar are pure reads and
 * don't need an audit row).
 */
const app = new Hono()
  .use('*', staffAuth, requireActiveStaff, signedInRateLimit)
  .route('/auth', auth)
  .route('/leave-calendar', leaveCalendar)
  .use('/leave/*', impersonate, audit)
  .use('/profile/*', impersonate, audit)
  .use('/admin/*', impersonate, audit)
  .use('/instructor/*', impersonate, audit)
  .route('/leave', leave)
  .route('/profile', profile)
  .route('/attention', attention)
  .route('/admin', admin)
  .route('/instructor', instructor)

export default app
