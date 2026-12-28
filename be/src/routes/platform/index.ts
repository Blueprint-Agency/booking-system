import { Hono } from 'hono'
import { requirePlatformAdmin, requirePlatformOperator } from '../../middleware/platform-admin'
import { signedInRateLimit } from '../../middleware/rate-limit'
import maintenance from './maintenance'
import signIn from './sign-in'
import tenants from './tenants'
import transfer from './transfer'
import { backupCodes, setup } from './two-factor'

/**
 * The super portal's branch: `/api/v1/platform/*`.
 *
 * Mounted beside `/portal` rather than inside it, deliberately. Everything under
 * `/portal` runs `staffAuth`, which resolves a tenant, checks the session's
 * Tenant claim against it and reads a `staff_users` row — three things
 * that are meaningless for a caller who belongs to no studio and is asking about
 * all of them. Nesting the super portal there would have meant carving
 * exceptions into the middleware every tenant-scoped request depends on, which
 * is how a tenancy gate stops being a gate.
 *
 * So: one gate, `requirePlatformAdmin`, and no tenant context at all. It covers
 * every route added below it. The routes above it are the sign-in step, which
 * runs before there is a session, and the setup of the two-factor it asks for.
 */
const app = new Hono()
  .route('/', signIn)
  .use('/two-factor/setup/*', requirePlatformOperator, signedInRateLimit)
  .route('/two-factor/setup', setup)
  .use('*', requirePlatformAdmin, signedInRateLimit)
  .route('/', backupCodes)
  .route('/', tenants)
  .route('/', transfer)
  .route('/', maintenance)

export default app
