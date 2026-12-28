import type { Context, MiddlewareHandler, Next } from 'hono'
import { withTenant } from '../db'
import { originTenantSlug } from '../lib/allowed-origins'
import { normaliseSlug } from '../services/tenants/slug'
import { resolveTenantBySlug } from '../services/tenants/tenants'
import { sessionClaimVerdict } from '../services/tenants/session-claim'
import { ERROR_CODES } from '../shared/error-codes'
import { logger, setLogContext } from '../shared/logger'
import { ADMISSION, createAdmission } from './admission'
import { AppError } from './error'

declare module 'hono' {
  interface ContextVariableMap {
    tenantId: string
    tenantCorroborated: boolean
  }
}

/**
 * The header the frontend proxies send. The API hostname never contains the
 * tenant — one backend serves everyone at `api.reservetoday.app`, so its own
 * Host header carries no tenant information and the caller has to say.
 */
export const TENANT_SLUG_HEADER = 'x-tenant-slug'

/**
 * Resolves the tenant for a request and attaches its id to the context.
 *
 * The header is **validated, never trusted**. It is set by our own proxies, and
 * a proxy is one forged header away from being impersonated, so every request
 * gets whichever corroboration it can carry:
 *
 * - **`Origin`, here.** A browser sets it and a page cannot lie about it, and
 *   under the subdomain scheme the origin *contains* the tenant —
 *   `https://acme.reservetoday.app`. So a header that disagrees with the origin
 *   is refused outright, which is the whole of the check for public routes.
 *   An origin that names no tenant (a server-side call from the proxy, which
 *   sends none at all; the bare local `http://localhost:3000`) is not evidence
 *   and refuses nothing.
 * - **The session claim, later.** Authenticated routes carry a statement of
 *   which studio the caller is signed into that the caller cannot edit: the
 *   Tenant stamped on their session row at sign-in (`assertTenantSessionClaim`,
 *   staff and members). The middlewares run it at the point they have it.
 *
 * A request that names no tenant at all is refused with `tenant_required`. The
 * paths that genuinely have no tenant never reach here — `app.ts` exempts them
 * by name before mounting this — so on every other path the absence is a caller
 * bug, and 400 is what turns it into one someone fixes.
 *
 * Resolution is also what OPENS the database's Tenant context: the rest of the
 * request runs inside `withTenant`, which is one transaction carrying
 * `app.tenant_id`, and that setting is what the Row-Level Security policies read
 * back (migration 0033). The two are welded together on purpose — a request that
 * reached a query with no context set would simply see nothing, and the way to
 * make that unreachable is to give the middleware that knows the tenant the job
 * of opening the context.
 */
export const resolveTenant: MiddlewareHandler = async (c, next) => {
  const headerSlug = normaliseSlug(c.req.header(TENANT_SLUG_HEADER) ?? '')
  const origin = c.req.header('origin')
  const originSlug = origin ? normaliseSlug(originTenantSlug(origin) ?? '') : null

  // The two statements about the tenant must agree. They are compared before
  // either is resolved, so the answer cannot depend on whether a slug happens
  // to exist — a forged header is refused identically whether it names a real
  // studio or an invented one.
  if (headerSlug && originSlug && headerSlug !== originSlug) {
    logger.warn(
      { headerSlug, originSlug, origin, path: c.req.path },
      'tenant: X-Tenant-Slug disagrees with Origin',
    )
    return c.json({ error: ERROR_CODES.tenant_mismatch }, 403)
  }

  // Either may stand alone. The origin is preferred when only it names a tenant
  // — a browser reaching `acme.reservetoday.app` without the proxy's header is
  // still unambiguously asking about `acme`.
  const slug = headerSlug || originSlug
  if (!slug) {
    // Nothing named a studio, so there is no honest answer to give. This used
    // to fall back to tenant #1 — a compatibility shim from the single-tenant
    // era, when "no tenant" and "the tenant" were the same thing. They stopped
    // being the same thing the moment a second studio existed, and what the
    // shim did after that was hand one studio's data to a request that had
    // simply forgotten to say whose data it wanted. A caller cannot notice
    // that; it gets a plausible answer about the wrong studio.
    //
    // Every path that legitimately carries no tenant is already exempted before
    // this middleware runs — health, the two webhooks, the whole super portal
    // branch, tenant lookup (`TENANT_CONTEXT_EXEMPT` in app.ts) — so anything
    // arriving here without a tenant is a bug in the caller, and saying so is
    // the only way it gets fixed rather than silently mis-answered.
    return c.json({ error: ERROR_CODES.tenant_required }, 400)
  }

  // An unknown slug is a 404 carrying the same body as any other 404 on this
  // API, so the header cannot be used to enumerate tenants.
  const resolved = await resolveTenantBySlug(slug)
  if (!resolved) return c.json({ error: ERROR_CODES.not_found }, 404)

  c.set('tenantId', resolved.tenant.id)
  c.set('tenantCorroborated', originSlug !== null)
  setLogContext({ tenantId: resolved.tenant.id })

  const ran = await admission.run(resolved.tenant.id, () => inOneTransaction(c, resolved.tenant.id, next), () => c.req.raw.signal)
  if (!ran) {
    // No line of its own: there may be thousands a minute (shared/flood-log.ts).
    setLogContext({ refused: 'busy' })
    c.header('Retry-After', String(ADMISSION.retryAfterSeconds))
    return c.json({ error: ERROR_CODES.too_many_requests, message: 'The system is busy. Try again in a moment.' }, 503)
  }
}

/** Every studio request takes its turn for a connection here (admission.ts). */
const admission = createAdmission(ADMISSION)

/** Thrown to roll a request back once it has been answered with an error. Never reaches anyone. */
const ROLL_BACK = new Error('the request ended in an error')

/**
 * The rest of the request, as the one transaction it is: committed when it was
 * answered, rolled back when it ended in an error, along with the after-commit
 * work it registered. The answer stands either way.
 *
 * Hono turns a thrown error into a response where it was thrown, so `next()`
 * resolves for a request that failed; `c.error` is what says it did.
 */
async function inOneTransaction(c: Context, tenantId: string, next: Next): Promise<void> {
  try {
    await withTenant(tenantId, async () => {
      await next()
      if (c.error && !keepsItsWrites(c)) throw ROLL_BACK
    })
  } catch (err) {
    if (err !== ROLL_BACK) throw err
  }
}

/**
 * The one refusal that must be remembered: a sign-up code guessed wrong counts
 * against the code (services/clients/register.ts), and a count taken back with
 * the request would let it be guessed for ever. An unexpected error there still
 * rolls back. The auth pools' own endpoints count attempts too, and answer a
 * refusal rather than throwing it, so theirs commits like any other answer.
 */
const COUNTS_ATTEMPTS = '/api/v1/public/members/register'
const keepsItsWrites = (c: Context): boolean => c.req.path === COUNTS_ATTEMPTS && c.error instanceof AppError

/**
 * Has anything other than the header itself vouched for this tenant?
 *
 * True when the browser's `Origin` named it.
 *
 * False means the *only* statement about the tenant is the header, which every
 * caller can set. Reads in that state are already fenced by Row-Level Security,
 * so the gate exists for the one thing a read cannot undo: **creating a row.**
 * Joining a studio on the strength of a header nobody corroborated is how a
 * forged header stops being a failed read and becomes a write.
 */
export function tenantCorroborated(c: Context): boolean {
  return c.get('tenantCorroborated') === true
}

/**
 * Read the resolved tenant inside a route handler.
 *
 * Throws rather than falling back: a route that reached a service without a
 * tenant would query across every tenant on the platform, and a loud 500 is the
 * only acceptable way for that to fail.
 */
export function tenantId(c: Context): string {
  const id = c.get('tenantId')
  // Invariant: only routes mounted behind `resolveTenant` call this — a wiring bug otherwise.
  if (!id) throw new Error('tenant not resolved — is the resolveTenant middleware mounted?')
  return id
}

/**
 * Does the tenant this request claims match the tenant the authenticated caller
 * actually belongs to?
 *
 * Called from the two studio auth middlewares, at the first moment the caller's own
 * row is in hand. A null `rowTenantId` is not read as tenant #1: `tenant_id` is
 * `NOT NULL` on every domain table (`tenantIdColumn`), so a null is not a
 * pre-tenancy row; it is a row that should not exist. Matching it against a studio would let it through, so
 * it matches nothing.
 */
export function tenantMatches(c: Context, rowTenantId: string | null): boolean {
  return rowTenantId !== null && rowTenantId === tenantId(c)
}

/**
 * The authenticated half of the check: was this session signed in on the Tenant
 * the request resolved to?
 *
 * Returns a refusal reason, or null when the request may proceed. Runs on
 * **both** studio middlewares — the claim is a column on our own session row, so
 * the member side gets it for nothing.
 *
 * A matching claim does **not** mark the Tenant corroborated. The claim is
 * whatever Tenant the sign-in resolved, and a
 * sign-in can resolve from `X-Tenant-Slug` alone — so it proves the session
 * belongs here, not that anything but a header ever vouched for "here". The
 * session path provisions nothing, so no write gate needs it today.
 */
export function assertTenantSessionClaim(
  c: Context,
  claimedTenantId: string | null,
): 'tenant_mismatch' | 'tenant_required' | null {
  const requestTenantId = tenantId(c)
  const verdict = sessionClaimVerdict({ requestTenantId, claimedTenantId })
  if (verdict === 'ok') return null
  logger.warn({ requestTenantId, claimedTenantId, verdict }, 'tenant: session claim refused')
  return verdict
}
