import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import type { OperatorSecondFactor } from '../../db/enums'
import { platformAuthSessions, platformAuthTwoFactors, platformAuthVerifications } from '../../db/schema/auth'
import type { AuthPoolHandler } from './better-auth'

/**
 * Two-factor on the super portal: every operator has an authenticator app, and
 * a session opens the portal only if it proved one.
 *
 * What a session proved is written on its row, by the endpoint that made it,
 * and read by the gate on every request (`middleware/platform-admin.ts`):
 *
 *   - nothing — the password alone. Good for asking for an emailed code.
 *   - `email` — an emailed code too. Good for setting up an authenticator, so
 *     knowing the password is not enough to enrol a device.
 *   - `authenticator` — an app's code or a backup code. Opens the portal.
 *
 * Setting one up is `operator-two-factor-setup.ts`. Studio staff are the staff
 * pool, where a second factor stays optional and none of this applies.
 */

/** What an operator's session has to do next, or `ready` when it opens the portal. */
export type OperatorStep = 'confirm_email' | 'set_up' | 'sign_in' | 'ready'

/** An authenticator that has confirmed a code. One being set up is not one yet. */
const confirmed = sql`${platformAuthTwoFactors.verified} is distinct from false`

/** Has this operator an authenticator? */
export async function isEnrolled(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: platformAuthTwoFactors.id })
    .from(platformAuthTwoFactors)
    .where(and(eq(platformAuthTwoFactors.userId, userId), confirmed))
    .limit(1)
  return Boolean(row)
}

/** Where a session stands, read from its row: a session ended meanwhile starts again. */
export async function operatorStep(sessionId: string, userId: string): Promise<OperatorStep> {
  const [session] = await db
    .select({ secondFactor: platformAuthSessions.secondFactor })
    .from(platformAuthSessions)
    .where(and(eq(platformAuthSessions.id, sessionId), eq(platformAuthSessions.userId, userId)))
    .limit(1)
  if (!session) return 'sign_in'
  if (await isEnrolled(userId)) return session.secondFactor === 'authenticator' ? 'ready' : 'sign_in'
  return session.secondFactor === 'email' ? 'set_up' : 'confirm_email'
}

/** What finishing a sign-in on each path proves. Any other path proves the password at most. */
const PROVES: Record<string, OperatorSecondFactor> = {
  '/two-factor/verify-otp': 'email',
  '/two-factor/verify-totp': 'authenticator',
  '/two-factor/verify-backup-code': 'authenticator',
}

/**
 * The platform pool's session hook: writes what the session proved, and makes
 * none for an emailed code once there is an authenticator, nor for the codes of
 * an authenticator that was never confirmed.
 */
export const operatorSessionHooks = {
  session: {
    create: {
      before: async (session: Record<string, unknown>, ctx?: { path?: string } | null) => {
        const secondFactor = PROVES[ctx?.path ?? ''] ?? null
        if (secondFactor && (secondFactor === 'authenticator') !== (await isEnrolled(String(session.userId)))) {
          throw new APIError('UNAUTHORIZED', { message: 'Invalid code' })
        }
        return { data: { ...session, secondFactor } as never }
      },
    },
  },
} satisfies BetterAuthOptions['databaseHooks']

/** Sign-in offers an emailed code only to an operator with no authenticator. After the two-factor plugin. */
export function authenticatorOnly() {
  return {
    id: 'authenticator-only',
    hooks: {
      after: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === '/sign-in/email',
          handler: createAuthMiddleware(async ctx => {
            const answer = ctx.context.returned as { twoFactorMethods?: string[] } | undefined
            if (!answer?.twoFactorMethods?.includes('totp')) return
            return ctx.json({ ...answer, twoFactorMethods: ['totp'] })
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

/** All the super portal asks of its pool over HTTP. Whatever else Better Auth serves, or adds, is `404`. */
const SERVED = new Set([
  '/ok',
  '/get-session',
  '/sign-in/email',
  '/sign-out',
  '/request-password-reset',
  '/reset-password',
  '/two-factor/send-otp',
  '/two-factor/verify-otp',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
])

/**
 * The platform pool as the outside reaches it: the paths above and no others,
 * so an authenticator is set up, replaced and turned off by our own routes only.
 *
 * Cookies are dropped, since the portal sends none and one could carry a
 * session or a "trust this device" past the second factor. The two-factor paths
 * finish a sign-in, which has no session yet, so they are told of none.
 */
export function platformPoolDoor(pool: AuthPoolHandler, basePath: string): AuthPoolHandler {
  const notFound = () => Response.json({ error: 'not_found' }, { status: 404 })
  return {
    handler: async request => {
      const path = new URL(request.url).pathname.slice(basePath.length)
      if (!SERVED.has(path) && !/^\/reset-password\/[^/]+$/.test(path)) return notFound()
      const headers = new Headers(request.headers)
      headers.delete('cookie')
      if (path.startsWith('/two-factor/')) headers.delete('authorization')
      if (path === '/two-factor/send-otp' && (await challengesAnEnrolled(headers.get('x-two-factor-challenge')))) {
        return Response.json({ message: 'Use your authenticator app or a backup code.' }, { status: 403 })
      }
      return pool.handler(new Request(request, { headers }))
    },
  }
}

/**
 * Is this sign-in challenge an enrolled operator's? Only ever a reason to
 * refuse, so its signature is left to the pool.
 */
async function challengesAnEnrolled(challenge: string | null): Promise<boolean> {
  const identifier = challenge?.split('.')[0]
  if (!identifier) return false
  const [pending] = await db
    .select({ userId: platformAuthVerifications.value })
    .from(platformAuthVerifications)
    .where(eq(platformAuthVerifications.identifier, identifier))
    .limit(1)
  return pending ? isEnrolled(pending.userId) : false
}
