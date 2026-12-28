import type { Context, MiddlewareHandler } from 'hono'
import { readPoolSession } from '../services/auth/better-auth'
import { operatorStep } from '../services/auth/operator-two-factor'
import { currentEnv } from '../env'
import { isPlatformAdmin, parsePlatformAdmins } from '../services/tenants/platform-admin'
import { ERROR_CODES } from '../shared/error-codes'
import { logger, setLogContext } from '../shared/logger'

declare module 'hono' {
  interface ContextVariableMap {
    platformAdminEmail: string
    platformOperator: { sessionId: string; userId: string; email: string }
  }
}

/**
 * The allowlist, read on every request.
 *
 * `PLATFORM_ADMIN_EMAIL` alone — no studio's staff account is folded in.
 * Folding one in as a bootstrap convenience would be the escalation this
 * module's own docstring warns about: it would make one studio's staff able to
 * create, list and suspend every other studio on the platform.
 * The platform operator is a level above any
 * studio, so it is named explicitly or not at all.
 *
 * Read when used rather than at import, so a test can name its own operator
 * (`currentEnv` in `src/env.ts`). A server's environment does not change after
 * boot, so there it is the same list every time.
 */
function platformAdmins(): string[] {
  return parsePlatformAdmins(currentEnv('PLATFORM_ADMIN_EMAIL'))
}

/*
 * Empty is allowed and means a super portal nobody can reach. That is the safe
 * failure for a missing environment variable — refusing everyone is recoverable,
 * admitting a studio's admin to the whole platform is not — and it is
 * announced at boot rather than discovered at the door.
 */
if (platformAdmins().length === 0) {
  logger.warn(
    'PLATFORM_ADMIN_EMAIL is unset — the super portal has no administrators and will refuse everyone.',
  )
}

/**
 * The gate on the super portal: three locks, in order.
 *
 *  1. **A `platform` pool session.** The super portal signs in through its own
 *     Better Auth instance, whose users are rows no studio can write. A studio
 *     session — staff or member, admin or not — is a row this pool has
 *     never seen, so it never reaches the allowlist at all.
 *  2. **The session's email on `PLATFORM_ADMIN_EMAIL`.** Read from the session
 *     on every request and remembered nowhere, so an address taken off the list
 *     is refused on its next request.
 *  3. **An authenticator, proved by this very session.** Also read on every
 *     request. An operator without one is not turned away but told, with
 *     `two_factor_setup_required`, what to do `next`
 *     (`services/auth/operator-two-factor.ts`).
 *
 * No `staff_users` row is read and no tenant is resolved. Being an admin
 * of a studio is a role inside that studio; it says nothing about the platform.
 *
 * The first two refuse with `not_found`, not `forbidden`: a signed-in staff member
 * poking at `/api/v1/platform/*` should learn nothing about whether the super
 * portal exists.
 */
export const requirePlatformAdmin: MiddlewareHandler = async (c, next) => {
  const refused = await admitOperator(c)
  if (refused) return refused
  const { sessionId, userId } = c.get('platformOperator')
  const step = await operatorStep(sessionId, userId)
  if (step !== 'ready') return c.json({ error: ERROR_CODES.two_factor_setup_required, next: step }, 403)
  await next()
}

/** The first two locks alone, for the routes that set up the third. */
export const requirePlatformOperator: MiddlewareHandler = async (c, next) => {
  const refused = await admitOperator(c)
  if (refused) return refused
  await next()
}

/** Name the operator on the context, or answer why not. */
async function admitOperator(c: Context): Promise<Response | null> {
  const header = c.req.header('authorization')
  if (!header?.startsWith('Bearer ')) return c.json({ error: ERROR_CODES.not_found }, 404)
  const token = header.slice(7).trim()
  if (!token) return c.json({ error: ERROR_CODES.not_found }, 404)

  const session = await readPoolSession('platform', token)
  if (!session) return c.json({ error: ERROR_CODES.not_found }, 404)
  setLogContext({ actorId: session.userId, pool: 'platform' })

  if (!isPlatformAdmin(session.email, platformAdmins())) {
    logger.warn({ userId: session.userId, path: c.req.path }, 'platform-admin: refused')
    return c.json({ error: ERROR_CODES.not_found }, 404)
  }

  const email = session.email.trim().toLowerCase()
  c.set('platformAdminEmail', email)
  c.set('platformOperator', { sessionId: session.sessionId, userId: session.userId, email })
  return null
}
