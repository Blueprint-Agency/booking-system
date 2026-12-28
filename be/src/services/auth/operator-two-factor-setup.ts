import { randomUUID } from 'node:crypto'
import { isAPIError } from 'better-auth/api'
import { generateRandomString, symmetricEncrypt } from 'better-auth/crypto'
import { and, eq, ne } from 'drizzle-orm'
import { db } from '../../db'
import { platformAuthSessions, platformAuthTwoFactors, platformAuthUsers } from '../../db/schema/auth'
import { PLATFORM_MAIL_FROM_NAME } from '../../lib/mailer-identity'
import { AppError, BadRequestError, ConflictError, ForbiddenError } from '../../shared/errors'
import { recordAuthEvent } from './auth-events'
import { operatorCodes, requestAddress } from './better-auth'
import { operatorStep, type OperatorStep } from './operator-two-factor'
import { AUTH_RATE_LIMITS, authRateLimitStorage, OPERATOR_CODE_ATTEMPTS } from './rate-limit'

/**
 * An operator setting up their authenticator, in order: a code to their email,
 * the app's key, one code from the app, and then their backup codes, shown once.
 * Each step is refused unless the session has done the one before it, and the
 * refusal says which is next, so the screen can always find its place.
 *
 * Better Auth sends and checks the codes. Its own `/two-factor/enable` asks for
 * the password only, so the key and the backup codes are written here, in the
 * form it reads them. The sign-in that follows is entirely its own.
 */

/** The signed-in operator, from the gate, and the request their session came on. */
export type Operator = { sessionId: string; userId: string; email: string; from: Headers }

export async function sendSetupCode(operator: Operator): Promise<void> {
  await expectStep(operator, 'confirm_email')
  const { retryAfter } = codeRequests.take(operator.userId, AUTH_RATE_LIMITS.codeRequest)
  if (retryAfter !== null) throw tooMany(retryAfter)
  // From here on signing in asks for a code too, with the pool's own lock on guesses.
  await writeUnconfirmed(operator.userId, 'keep')
  await asRefusal(operatorCodes.mail({ headers: sessionHeaders(operator) }))
}

export async function confirmSetupEmail(operator: Operator, code: string): Promise<void> {
  await expectStep(operator, 'confirm_email')
  await checked(operator, () => operatorCodes.checkMailed({ headers: sessionHeaders(operator), body: { code } }))
  await db
    .update(platformAuthSessions)
    .set({ secondFactor: 'email' })
    .where(eq(platformAuthSessions.id, operator.sessionId))
}

/** A new key for the operator's app, in place of any shown before. */
export async function startAuthenticator(operator: Operator): Promise<{ key: string; uri: string }> {
  await expectStep(operator, 'set_up')
  const key = base32(await writeUnconfirmed(operator.userId, 'replace'))
  const issuer = encodeURIComponent(PLATFORM_MAIL_FROM_NAME)
  const uri = `otpauth://totp/${issuer}:${encodeURIComponent(operator.email)}?secret=${key}&issuer=${issuer}&digits=6&period=30`
  return { key, uri }
}

/** The app's first code: two-factor is on, this session has it, and the operator's others are over. */
export async function confirmAuthenticator(operator: Operator, code: string): Promise<{ backupCodes: string[] }> {
  await expectStep(operator, 'set_up')
  await checked(operator, () => operatorCodes.checkAuthenticator({ headers: sessionHeaders(operator), body: { code } }))
  const { backupCodes, stored } = await newBackupCodes()
  const address = await requestAddress(operator.from)
  await db.transaction(async tx => {
    // Confirmed above, unless another tab has since asked for a new key.
    const [confirmed] = await tx
      .update(platformAuthTwoFactors)
      .set({ backupCodes: stored })
      .where(and(eq(platformAuthTwoFactors.userId, operator.userId), eq(platformAuthTwoFactors.verified, true)))
      .returning({ id: platformAuthTwoFactors.id })
    if (!confirmed) throw setupRequired('set_up')
    await tx
      .update(platformAuthSessions)
      .set({ secondFactor: 'authenticator' })
      .where(eq(platformAuthSessions.id, operator.sessionId))
    await tx
      .delete(platformAuthSessions)
      .where(and(eq(platformAuthSessions.userId, operator.userId), ne(platformAuthSessions.id, operator.sessionId)))
    await recordAuthEvent(
      { pool: 'platform', kind: 'two_factor_enrolled', actorUserId: operator.userId, ...address },
      tx,
    )
  })
  return { backupCodes }
}

/** New backup codes for an operator who is fully signed in, for a fresh code from their app. The old ones stop working. */
export async function regenerateBackupCodes(operator: Operator, code: string): Promise<{ backupCodes: string[] }> {
  await checked(operator, () => operatorCodes.checkAuthenticator({ headers: sessionHeaders(operator), body: { code } }))
  const { backupCodes, stored } = await newBackupCodes()
  const address = await requestAddress(operator.from)
  await db.transaction(async tx => {
    await tx
      .update(platformAuthTwoFactors)
      .set({ backupCodes: stored })
      .where(eq(platformAuthTwoFactors.userId, operator.userId))
    await recordAuthEvent(
      { pool: 'platform', kind: 'backup_codes_regenerated', actorUserId: operator.userId, ...address },
      tx,
    )
  })
  return { backupCodes }
}

/** The super portal's one refusal for a session that still has to set up, naming what it does next. */
export const setupRequired = (next: Exclude<OperatorStep, 'ready'>) =>
  new ForbiddenError('two_factor_setup_required', { next })

async function expectStep(operator: Operator, expected: OperatorStep): Promise<void> {
  const step = await operatorStep(operator.sessionId, operator.userId)
  if (step === expected) return
  throw step === 'ready' ? new ConflictError('two_factor_already_set_up') : setupRequired(step)
}

const codeRequests = authRateLimitStorage()
const codeAttempts = authRateLimitStorage()

const tooMany = (retryAfter: number) => new AppError(429, 'too_many_requests', { retry_after: retryAfter })

/** Check a code, counted before it is checked so that guesses sent together all count. A right one clears the count. */
async function checked(operator: Operator, check: () => Promise<unknown>): Promise<void> {
  const { retryAfter } = codeAttempts.take(operator.userId, OPERATOR_CODE_ATTEMPTS)
  if (retryAfter !== null) throw tooMany(retryAfter)
  await asRefusal(check())
  codeAttempts.giveBack(operator.userId)
}

/** Better Auth's refusal of a code, as ours. */
async function asRefusal(work: Promise<unknown>): Promise<void> {
  try {
    await work
  } catch (err) {
    if (!isAPIError(err)) throw err
    const code = (err.body as { code?: string } | undefined)?.code
    if (code === 'INVALID_CODE') throw new BadRequestError('invalid_otp')
    if (code === 'OTP_HAS_EXPIRED' || code === 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE') throw new BadRequestError('otp_expired')
    if (err.statusCode === 429) throw new AppError(429, 'too_many_requests')
    throw err
  }
}

/** What Better Auth reads off a request: whose session, and from where. */
function sessionHeaders({ from }: Operator): Headers {
  const headers = new Headers()
  for (const name of ['authorization', 'x-forwarded-for', 'user-agent']) {
    const value = from.get(name)
    if (value) headers.set(name, value)
  }
  return headers
}

/** 148 bits, and forty characters once written in base32 for typing by hand. */
const SECRET_LENGTH = 25

/**
 * Write an authenticator that has confirmed nothing yet, with a key nobody has
 * seen. `keep` leaves one already there; `replace` gives it a new key.
 */
async function writeUnconfirmed(userId: string, existing: 'keep' | 'replace'): Promise<string> {
  const secret = generateRandomString(SECRET_LENGTH, 'a-z', 'A-Z', '0-9')
  const key = await operatorCodes.secret()
  const row = {
    id: randomUUID(),
    userId,
    verified: false,
    secret: await symmetricEncrypt({ key, data: secret }),
    // None until the first code is right.
    backupCodes: await symmetricEncrypt({ key, data: '[]' }),
  }
  await db.transaction(async tx => {
    // One setup at a time per operator, so a confirmed authenticator is never written over.
    await tx
      .select({ id: platformAuthUsers.id })
      .from(platformAuthUsers)
      .where(eq(platformAuthUsers.id, userId))
      .for('update')
    const [held] = await tx
      .select({ verified: platformAuthTwoFactors.verified })
      .from(platformAuthTwoFactors)
      .where(eq(platformAuthTwoFactors.userId, userId))
    if (held && held.verified !== false) throw setupRequired('sign_in')
    if (!held || existing === 'replace') {
      await tx.delete(platformAuthTwoFactors).where(eq(platformAuthTwoFactors.userId, userId))
      await tx.insert(platformAuthTwoFactors).values(row)
    }
    await tx.update(platformAuthUsers).set({ twoFactorEnabled: true }).where(eq(platformAuthUsers.id, userId))
  })
  return secret
}

const BACKUP_CODES = 10

/** Ten codes in Better Auth's own shape, `aB3dE-fG4hJ`, and the form it stores them in. */
async function newBackupCodes(): Promise<{ backupCodes: string[]; stored: string }> {
  const backupCodes = Array.from({ length: BACKUP_CODES }, () => {
    const code = generateRandomString(10, 'a-z', '0-9', 'A-Z')
    return `${code.slice(0, 5)}-${code.slice(5)}`
  })
  return { backupCodes, stored: await symmetricEncrypt({ key: await operatorCodes.secret(), data: JSON.stringify(backupCodes) }) }
}

/** RFC 4648 base32, unpadded: how an authenticator app takes a key. */
function base32(text: string): string {
  const bits = [...Buffer.from(text)].map(byte => byte.toString(2).padStart(8, '0')).join('')
  return bits.replace(/.{1,5}/g, five => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(five.padEnd(5, '0'), 2)]!)
}
