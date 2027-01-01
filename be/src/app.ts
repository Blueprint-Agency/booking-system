import { Hono, type MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { sql } from 'drizzle-orm'
import { db } from './db'
import { originAllowed } from './lib/allowed-origins'
import { compressLargeReads } from './middleware/compress'
import { errorBoundary, onAppError } from './middleware/error'
import { limitPerAddress, RATE_LIMITS, sayWhenToRetry } from './middleware/rate-limit'
import { readRequestBody } from './middleware/request-body'
import { requestId } from './middleware/request-id'
import { requestLogger } from './middleware/logger'
import { resolveTenant } from './middleware/tenant'
import { maintenanceGate } from './middleware/maintenance'

import { requireActiveTenant, requireActiveTenantForMembers } from './middleware/require-active-tenant'
import { ERROR_CODES } from './shared/error-codes'
import {
  AUTH_BASE_PATH,
  authPools,
  type AuthPool,
  type AuthPoolHandler,
} from './services/auth/better-auth'
import { resetLinkRedirect } from './services/auth/reset-link'
import { isKnownSlug } from './services/tenants/tenants'

import publicRoutes from './routes/public'
import clientRoutes from './routes/client'
import portalRoutes from './routes/portal'
import platformRoutes from './routes/platform'
import webhookRoutes from './routes/webhooks'

const app = new Hono()

app.use('*', requestId)
app.use('*', requestLogger)
app.use('*', errorBoundary)
app.onError(onAppError)
app.use('*', secureHeaders())
app.use('*', sayWhenToRetry)

// CORS — every tenant subdomain in this environment, plus the single-valued
// origins that predate tenancy. A tenant is created by inserting a row, so its
// origin cannot be listed in advance; `FRONTEND_URLS` carries the
// wildcards and lib/origin.ts does the matching, one label deep. The same
// allowlist backs the auth pools' trusted origins and the public-route slug
// validation — see lib/allowed-origins.ts.
//
// Sessions travel as bearer tokens, not cookies (services/auth/better-auth.ts).
app.use(
  '*',
  cors({
    origin: origin => (originAllowed(origin) ? origin : null),
    credentials: true,
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'X-Impersonate-Staff-Id',
      'X-Impersonation-Grant',
      'X-Request-Id',
      'X-Tenant-Slug',
      'X-Two-Factor-Challenge',
    ],
    // Better Auth hands a new session's bearer token back in this header, and a
    // cross-origin page cannot read a header CORS does not expose. The
    // second-factor challenge travels the same way (`two-factor-challenge.ts`),
    // and `Retry-After` says when a refused call is worth making again.
    exposeHeaders: ['set-auth-token', 'set-two-factor-challenge', 'Retry-After'],
    // Every call carries headers a browser must ask about first. Letting it
    // remember the answer saves a round trip on each repeat of a call, and
    // saves this server the request. Two hours is the longest Chrome keeps one.
    maxAge: 2 * 60 * 60,
  }),
)
// Inside CORS, so a preflight never reaches it and `Vary` keeps CORS's `Origin`.
app.use('/api/v1/*', compressLargeReads)

// Maintenance mode (services/platform/maintenance.ts): while the super portal
// has it on, every tenant-facing request — member, staff, public, a studio
// sign-in — is answered `503 maintenance` with the platform's message. No
// bypass for anyone on a studio's hostname. After CORS, so the page that made
// the call can read the 503 (a preflight never reaches here: CORS answers it).
// Gated by exemption, so a surface added later is closed with the rest. Open:
//
//   - the super portal and its sign-in, which is how maintenance is switched off;
//   - the health checks (`/health` is outside `/api/v1` altogether);
//   - the payment and mail webhooks — a payment taken before the switch still
//     has to land, and the provider retries a 503 only for so long;
//   - the slug lookup the frontends' proxies make for every page, server-side.
//     It writes nothing, and without it neither app could render anything —
//     the maintenance screen included.
const MAINTENANCE_EXEMPT = (path: string) =>
  path === '/api/v1/healthz' ||
  path.startsWith('/api/v1/webhooks/') ||
  path === '/api/v1/platform' ||
  path.startsWith('/api/v1/platform/') ||
  path.startsWith(`${AUTH_BASE_PATH.platform}/`) ||
  isTenantLookup(path)

app.use('/api/v1/*', (c, next) => (MAINTENANCE_EXEMPT(c.req.path) ? next() : maintenanceGate(c, next)))

// Tenant slug resolution is the one public route on *every* request path: the
// frontend proxies call it per incoming Host header, server-side, so one
// address asks for every studio's visitors. It gets budgets of its own instead
// of an exemption.
const TENANT_LOOKUP_PREFIX = '/api/v1/public/tenants/by-slug/'
const isTenantLookup = (path: string) => path.startsWith(TENANT_LOOKUP_PREFIX)

// What one address may ask for, before anything is read or a connection taken
// (middleware/rate-limit.ts, where the numbers are explained). Each kind of
// path has a budget of its own, so a busy timetable cannot use up the webhooks'.
// Every path has one: whatever is not named here is counted as public. The
// signed-in person's own budget comes after the auth middlewares, in the routes.
const signedInPerAddress = limitPerAddress(RATE_LIMITS.signedInPerAddress)
const ADDRESS_LIMITS: ReadonlyArray<{ covers: (path: string) => boolean; limiter: MiddlewareHandler }> = [
  {
    covers: path => isTenantLookup(path) && isKnownSlug(path.slice(TENANT_LOOKUP_PREFIX.length)),
    limiter: limitPerAddress(RATE_LIMITS.knownSlugPerAddress),
  },
  { covers: isTenantLookup, limiter: limitPerAddress(RATE_LIMITS.otherSlugPerAddress) },
  { covers: path => path.startsWith('/api/v1/webhooks/'), limiter: limitPerAddress(RATE_LIMITS.webhookPerAddress) },
  {
    covers: path => Object.values(AUTH_BASE_PATH).some(base => path.startsWith(`${base}/`)),
    limiter: limitPerAddress(RATE_LIMITS.authPerAddress),
  },
  {
    covers: path => /^\/api\/v1\/me\/bookings\/[^/]+\/attendance$/.test(path),
    limiter: limitPerAddress(RATE_LIMITS.scanResultPerAddress, signedInPerAddress),
  },
  { covers: path => /^\/api\/v1\/(me|portal|platform)(\/|$)/.test(path), limiter: signedInPerAddress },
  // The host's own checks, which must be answered whatever else its address asked.
  { covers: path => path === '/health' || path === '/api/v1/healthz', limiter: limitPerAddress(RATE_LIMITS.publicPerAddress) },
  { covers: () => true, limiter: limitPerAddress(RATE_LIMITS.publicPerAddress) },
]
app.use('*', (c, next) => ADDRESS_LIMITS.find(kind => kind.covers(c.req.path))!.limiter(c, next))
app.on('POST', '/api/v1/public/members/register', limitPerAddress(RATE_LIMITS.registrationPerAddress))

// The whole body, before `resolveTenant` below takes a database connection for
// the rest of the request: a connection never waits on a caller still sending.
app.use('*', readRequestBody)

// Which tenant is this request about? After the rate limiters, so a flood of
// forged slugs is throttled before it reaches the lookup, and before the routes,
// which all read `c.get('tenantId')`.
//
// Three paths are exempt, because resolution now also opens a database
// transaction (see middleware/tenant.ts):
//
//   - `/api/v1/healthz` is a liveness probe, and a liveness probe that needs the
//     database is a liveness probe that fails a deploy for the wrong reason.
//     (`/health` is the one that deliberately checks the database.)
//   - the slug lookup reads only `tenants`, which carries no policy — and it
//     sits on every request the frontends make, mostly answered from memory, so
//     wrapping it would buy a transaction per page view for nothing.
//   - the payment provider's webhook resolves its OWN tenant, off the signed
//     body's payment intent (services/billing/webhook-handler.ts). Opening a
//     context here would hold a pooled connection while the event is still
//     being checked, refuse the real context as another studio's — and, worse,
//     would give an event that names no tenant a tenant anyway. The mail
//     provider's webhook is exempt for the same reason: it reads its tenant off
//     the event's signed tag (services/notifications/delivery-outcomes.ts).
//   - the super portal's own branch is cross-tenant by definition: it lists
//     every studio and creates the ones that do not exist yet, so there is no
//     single tenant to resolve and no honest context to open. Its gate is
//     `requirePlatformAdmin`, which reads no tenant at all. Its auth pool is
//     exempt for the same reason: the super portal signs in on no studio.
//   - a staff or member password-reset link. It is opened from an inbox, so it
//     carries no `X-Tenant-Slug` and no `Origin`; it reads nothing, only hands
//     the token to the page that sets the password (below), which does run
//     inside a context. The mail was sent from inside one when it was asked for.
const TENANT_CONTEXT_EXEMPT = (path: string) =>
  path === '/api/v1/healthz' ||
  path === '/api/v1/webhooks/resend' ||
  // Each studio's own payment account delivers to its own endpoint, whose slug
  // is the routing key. It resolves its own tenant — the slug selects a
  // signing secret and the signature check is what settles it — so no header
  // or Origin is asked to name one first.
  path.startsWith('/api/v1/webhooks/stripe/') ||
  path === '/api/v1/platform' ||
  path.startsWith('/api/v1/platform/') ||
  path.startsWith(`${AUTH_BASE_PATH.platform}/`) ||
  path.startsWith(`${AUTH_BASE_PATH.staff}/reset-password/`) ||
  path.startsWith(`${AUTH_BASE_PATH.client}/reset-password/`) ||
  isTenantLookup(path)

app.use('/api/v1/*', (c, next) =>
  TENANT_CONTEXT_EXEMPT(c.req.path) ? next() : resolveTenant(c, next),
)

app.get('/', c =>
  c.json({
    name: 'reservetoday-be',
    status: 'running',
  }),
)

// Smoke-test endpoint per spec — Phase E verification step.
app.get('/api/v1/healthz', c => c.json({ ok: true }))

app.get('/health', async c => {
  try {
    await db.execute(sql`SELECT 1`)
    return c.json({ status: 'ok', db: 'ok', timestamp: new Date().toISOString() })
  } catch {
    return c.json({ status: 'error', db: 'unreachable', timestamp: new Date().toISOString() }, 503)
  }
})

// Suspension, enforced. A suspended studio still *resolves* — the frontends
// render a paused page rather than a 404 — but nothing it owns may be read or
// written until it is reactivated. The super portal is exempt, because it is
// what lifts the suspension.
app.use('/api/v1/me/*', requireActiveTenant)
app.use('/api/v1/portal/*', requireActiveTenant)
app.use('/api/v1/public/*', requireActiveTenantForMembers)
app.use(`${AUTH_BASE_PATH.client}/*`, requireActiveTenantForMembers)

app.route('/api/v1/public', publicRoutes)
app.route('/api/v1/me', clientRoutes)
app.route('/api/v1/portal', portalRoutes)
app.route('/api/v1/platform', platformRoutes)
app.route('/api/v1/webhooks', webhookRoutes)

// A staff or member set-password link opened from an inbox, answered
// ahead of the pool's own GET — which looks the token up, outside any Tenant
// context, where the pool's tables show it nothing. See `resetLinkRedirect`.
for (const pool of ['staff', 'client'] as const) {
  app.get(`${AUTH_BASE_PATH[pool]}/reset-password/:token`, c => {
    const to = resetLinkRedirect(c.req.param('token'), c.req.query('callbackURL'))
    if (!to) return c.json({ error: ERROR_CODES.origin_not_allowed }, 403)
    return c.redirect(to, 302)
  })
}

// The three Better Auth pools (services/auth/better-auth.ts), each answering on
// its own base path, mounted the way Better Auth's Hono integration describes.
// `client` and `staff` run inside the Tenant context `resolveTenant` opened, so
// the codes they mail are worded and signed by that studio.
for (const [pool, auth] of Object.entries(authPools) as Array<[AuthPool, AuthPoolHandler]>) {
  app.on(['GET', 'POST'], `${AUTH_BASE_PATH[pool]}/*`, c => auth.handler(c.req.raw))
}

// Unmatched routes — consistent JSON shape instead of Hono's default text 404.
app.notFound(c => c.json({ error: ERROR_CODES.not_found }, 404))

export default app
