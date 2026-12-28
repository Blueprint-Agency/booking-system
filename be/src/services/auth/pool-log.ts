import type { BetterAuthOptions } from 'better-auth'
import type { AuthPool } from '../../db/enums'
import { withoutValues } from '../../shared/log-error'
import { logger } from '../../shared/logger'

type Log = NonNullable<NonNullable<BetterAuthOptions['logger']>['log']>

/**
 * What a pool has to say, written by our logger. Left to itself Better Auth
 * prints to the console, where a failed query shows its parameters: an email, a
 * reset token, a session token.
 *
 * Its error goes in `err`, which is written without them (shared/log-error.ts).
 * Anything else it passes along is left out, since it may be the caller's own.
 */
export function poolLog(pool: AuthPool): Log {
  return (level, message, ...details) => {
    // Better Auth hands some errors over in the message's place.
    const said: unknown = message
    const err = [said, ...details].find(value => value instanceof Error)
    const text = typeof said === 'string' && said ? withoutValues(said) : 'sign-in error'
    logger[level]({ scope: 'auth', pool, ...(err ? { err } : {}) }, text)
  }
}
