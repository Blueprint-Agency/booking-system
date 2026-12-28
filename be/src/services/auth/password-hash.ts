import bcrypt from 'bcryptjs'
import { APIError } from 'better-auth/api'
import { hashPassword, verifyPassword } from 'better-auth/crypto'

/**
 * How the staff and platform pools check a password: Better Auth's own scrypt
 * hash, or a bcrypt digest carried over from the previous auth provider.
 *
 * That provider exported its password digests as bcrypt, and the one-off user
 * import wrote them onto the credential account as they were, so a staff member
 * kept the password they had rather than being sent a reset. The two formats
 * cannot be confused: bcrypt's modular-crypt string starts `$2a$`/`$2b$`/`$2y$`,
 * Better Auth's is `salt:key` in hex.
 *
 * Hashing a new password is left to Better Auth, so a digest is bcrypt only
 * until its owner next sets a password, and the reset or change writes scrypt.
 */
export function isBcryptDigest(hash: string): boolean {
  return /^\$2[aby]\$/.test(hash)
}

export function verifyPoolPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  return hashing.run(() => (isBcryptDigest(hash) ? bcrypt.compare(password, hash) : verifyPassword({ hash, password })))
}

/** Better Auth's hash of a new password. Every hash and check on every pool takes its turn here. */
export function hashPoolPassword(password: string): Promise<string> {
  return hashing.run(() => hashPassword(password))
}

/**
 * How many passwords are hashed at once, and how many may wait.
 *
 * A hash is slow on purpose: about a tenth of a second of a whole core and
 * 32 MB. The API runs on one core, which it shares with everything else, so
 * hashes side by side finish no sooner and starve the rest. Two at once, so one
 * slow old bcrypt digest does not hold the line. Twenty waiting is about two
 * seconds, and a class of forty signing in over a minute never meets it; past
 * that a caller is told to try again, rather than left holding a database
 * connection for an answer they will have given up on.
 */
export const HASHING = { running: 2, waiting: 20 } as const

/** Runs `running` pieces of work at once, oldest first, and refuses past `waiting`. */
export function hashingTurns(limits: { running: number; waiting: number }) {
  let running = 0
  const queue: Array<() => void> = []
  return {
    async run<T>(work: () => Promise<T>): Promise<T> {
      if (running < limits.running) running++
      else if (queue.length >= limits.waiting) {
        // As the pools' limiters refuse: Better Auth answers with this as it is.
        throw new APIError('TOO_MANY_REQUESTS', { message: 'too_many_requests' }, { 'X-Retry-After': '5' })
      } else await new Promise<void>(resolve => queue.push(resolve))
      try {
        return await work()
      } finally {
        // The turn passes straight to the next in line, or is given up.
        const next = queue.shift()
        if (next) next()
        else running--
      }
    },
  }
}

const hashing = hashingTurns(HASHING)
