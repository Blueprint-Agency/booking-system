import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { and, asc, eq, inArray, or } from 'drizzle-orm'
import {
  frontendOrigin,
  HARNESS_PASSWORD,
  harnessAddress,
  integrationTestsEnabled,
  SKIP_REASON,
  startTestApp,
  type TestApp,
} from './harness'
import { mailedCode } from './operator-sign-in'
import { totp } from './totp'
import { withEnv } from './with-env'

const run = Date.now().toString(36)
const operatorAddress = (who: string) => `${who}-${run}@two-factor.test`

const FIRST_TIMER = operatorAddress('first-timer')
const TARGET = operatorAddress('target')
const TWO_TABS = operatorAddress('two-tabs')
const ENROLLED = operatorAddress('enrolled')
const FORGETFUL = operatorAddress('forgetful')
const BACKUPS = operatorAddress('backups')
const GUESSED = operatorAddress('guessed')
const LOST_PHONE = operatorAddress('lost-phone')
const BYSTANDER = operatorAddress('bystander')
const EVERYONE = [FIRST_TIMER, TARGET, TWO_TABS, ENROLLED, FORGETFUL, BACKUPS, GUESSED, LOST_PHONE, BYSTANDER]

const WRONG = '000000'

/**
 * Two-factor on the super portal, over HTTP as the portal's pages call it.
 * An operator here has a password and nothing else until a test sets it up.
 */
describe('operator two-factor', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  withEnv({ PLATFORM_ADMIN_EMAIL: EVERYONE.join(',') })

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let discardedMail!: typeof import('../lib/mailer').discardedMail

  /** A page of the super portal, from an address of its own. */
  const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    harness.app.request(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: frontendOrigin('platform', null),
        'X-Forwarded-For': harnessAddress(),
        ...headers,
      },
      body: JSON.stringify(body),
    })
  const pool = (path: string, body: unknown, headers?: Record<string, string>) =>
    post(`/api/v1/auth/platform${path}`, body, headers)
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
  const setup = (token: string, path: string, body?: unknown) =>
    post(`/api/v1/platform/two-factor/setup${path}`, body, bearer(token))
  const studios = (token: string) => harness.app.request('/api/v1/platform/tenants', { headers: bearer(token) })

  /** The status, the error code, and the step a refusal names. */
  const refusal = async (res: Response) => {
    const { error, next } = (await res.json()) as { error?: string; next?: string }
    return [res.status, error, next]
  }
  const required = (next: string) => [403, 'two_factor_setup_required', next]

  const signIn = async (email: string, password = HARNESS_PASSWORD) => {
    const res = await pool('/sign-in/email', { email, password })
    assert.equal(res.status, 200, await res.clone().text())
    const body = (await res.json()) as { twoFactorMethods?: string[] }
    return {
      token: res.headers.get('set-auth-token'),
      challenge: { 'X-Two-Factor-Challenge': res.headers.get('set-two-factor-challenge') ?? '' },
      methods: body.twoFactorMethods,
    }
  }
  /** Whatever token an answer carries is no session: it reads as signed out, and opens nothing. */
  const isSignedOut = async (token: string | null) => {
    if (!token) return
    const read = await harness.app.request('/api/v1/auth/platform/get-session', { headers: bearer(token) })
    assert.equal(await read.json(), null)
    assert.equal((await studios(token)).status, 404)
  }
  /** Signed in with the password alone, as an operator with no two-factor is. */
  const withPassword = async (email: string) => {
    const { token } = await signIn(email)
    assert.ok(token, 'the password alone gives a session to set up with')
    return token
  }
  const confirmEmail = async (token: string, email: string) => {
    assert.equal((await setup(token, '/email-code')).status, 200)
    const res = await setup(token, '/email-code/confirm', { code: mailedCode(discardedMail, email) })
    assert.equal(res.status, 200, await res.clone().text())
  }
  const showKey = async (token: string) => {
    const res = await setup(token, '/authenticator')
    assert.equal(res.status, 200, await res.clone().text())
    return ((await res.json()) as { key: string }).key
  }
  const enrol = async (email: string) => {
    const token = await withPassword(email)
    await confirmEmail(token, email)
    const key = await showKey(token)
    const res = await setup(token, '/authenticator/confirm', { code: totp(key) })
    assert.equal(res.status, 200, await res.clone().text())
    return { token, key, backupCodes: ((await res.json()) as { backup_codes: string[] }).backup_codes }
  }

  const idOf = async (email: string) => {
    const [user] = await harness.db
      .select({ id: schema.platformAuthUsers.id })
      .from(schema.platformAuthUsers)
      .where(eq(schema.platformAuthUsers.email, email))
    return user!.id
  }
  const eventsAbout = async (email: string) => {
    const id = await idOf(email)
    const rows = await harness.db
      .select({ kind: schema.authEvents.kind, tenantId: schema.authEvents.tenantId })
      .from(schema.authEvents)
      .where(
        and(
          eq(schema.authEvents.pool, 'platform'),
          or(eq(schema.authEvents.actorUserId, id), eq(schema.authEvents.subjectUserId, id)),
        ),
      )
      .orderBy(asc(schema.authEvents.createdAt))
    assert.ok(rows.every(row => row.tenantId === null), "an operator's events are at no studio")
    return rows.map(row => row.kind)
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    ;({ discardedMail } = await import('../lib/mailer'))
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    const { hashPassword } = await import('better-auth/crypto')
    const password = await hashPassword(HARNESS_PASSWORD)
    for (const email of EVERYONE) {
      const userId = await ensureAuthUser(harness.db, 'platform', { email, name: email })
      await harness.db
        .insert(schema.platformAuthAccounts)
        .values({ id: `account-${email}`, accountId: userId, providerId: 'credential', userId, password })
    }
  })

  after(async () => {
    if (!harness) return
    const ids = await Promise.all(EVERYONE.map(idOf))
    await harness.db
      .delete(schema.authEvents)
      .where(or(inArray(schema.authEvents.actorUserId, ids), inArray(schema.authEvents.subjectUserId, ids)))
    await harness.db.delete(schema.platformAuthUsers).where(inArray(schema.platformAuthUsers.email, EVERYONE))
    await harness.close()
  })

  test('AUTH-37 an operator without two-factor is led through setup, one step at a time, and only then let in', async () => {
    const token = await withPassword(FIRST_TIMER)
    assert.deepEqual(await refusal(await studios(token)), required('confirm_email'))
    // Each step waits for the one before it, and says which that is.
    assert.deepEqual(await refusal(await setup(token, '/authenticator')), required('confirm_email'))
    assert.deepEqual(await refusal(await setup(token, '/authenticator/confirm', { code: '123456' })), required('confirm_email'))
    assert.deepEqual(await refusal(await post('/api/v1/platform/two-factor/backup-codes', { code: '123456' }, bearer(token))), required('confirm_email'))

    await confirmEmail(token, FIRST_TIMER)
    assert.deepEqual(await refusal(await studios(token)), required('set_up'))

    const shown = await setup(token, '/authenticator')
    const { key, uri } = (await shown.json()) as { key: string; uri: string }
    assert.match(key, /^[A-Z2-7]{40}$/)
    const link = new URL(uri)
    assert.equal(link.protocol, 'otpauth:')
    assert.equal(link.searchParams.get('secret'), key)
    assert.ok(decodeURIComponent(link.pathname).endsWith(`:${FIRST_TIMER}`), 'the app can say whose code it is')
    assert.deepEqual(await refusal(await studios(token)), required('set_up'))

    const done = await setup(token, '/authenticator/confirm', { code: totp(key) })
    assert.equal(done.status, 200, await done.clone().text())
    const { backup_codes } = (await done.json()) as { backup_codes: string[] }
    assert.equal(new Set(backup_codes).size, 10)

    assert.equal((await studios(token)).status, 200)
    // Shown once: nothing hands out the key or the codes again.
    assert.deepEqual(await refusal(await setup(token, '/authenticator')), [409, 'two_factor_already_set_up', undefined])
    assert.deepEqual(await eventsAbout(FIRST_TIMER), ['sign_in', 'code_sent', 'two_factor_enrolled'])
  })

  test('AUTH-38 someone who knows only the password cannot enrol a device, by any route', async () => {
    const token = await withPassword(TARGET)
    assert.equal((await setup(token, '/email-code')).status, 200)
    assert.deepEqual(await refusal(await setup(token, '/email-code/confirm', { code: WRONG })), [400, 'invalid_otp', undefined])
    assert.deepEqual(await refusal(await setup(token, '/authenticator')), required('confirm_email'))

    // The pool's own endpoints for it are not served, with a session or without.
    for (const path of ['/two-factor/enable', '/two-factor/disable', '/two-factor/get-totp-uri', '/two-factor/generate-backup-codes', '/update-session', '/change-password']) {
      const res = await pool(path, { password: HARNESS_PASSWORD, secondFactor: 'authenticator' }, bearer(token))
      assert.equal(res.status, 404, path)
    }
    // Nor does a code offered beside the session count as anything.
    assert.notEqual((await pool('/two-factor/verify-totp', { code: '123456' }, bearer(token))).status, 200)
    assert.deepEqual(await refusal(await studios(token)), required('confirm_email'))

    // Signing in again asks for the emailed code first, now that one was asked for.
    const again = await signIn(TARGET)
    await isSignedOut(again.token)
    assert.deepEqual(again.methods, ['otp'])
  })

  test('AUTH-39 a session opened before two-factor was set up is worth nothing after it, wherever it had got to', async () => {
    const early = await withPassword(TWO_TABS)
    const confirmed = await withPassword(TWO_TABS)
    await confirmEmail(confirmed, TWO_TABS)
    const { token } = await (async () => {
      // This one's sign-in is challenged by email, which the code answers.
      const { challenge } = await signIn(TWO_TABS)
      assert.equal((await pool('/two-factor/send-otp', {}, challenge)).status, 200)
      const res = await pool('/two-factor/verify-otp', { code: mailedCode(discardedMail, TWO_TABS) }, challenge)
      const session = res.headers.get('set-auth-token')!
      assert.deepEqual(await refusal(await studios(session)), required('set_up'))
      const key = await showKey(session)
      assert.equal((await setup(session, '/authenticator/confirm', { code: totp(key) })).status, 200)
      return { token: session }
    })()

    assert.equal((await studios(token)).status, 200)
    assert.deepEqual(await refusal(await studios(early)), [404, 'not_found', undefined])
    assert.deepEqual(await refusal(await studios(confirmed)), [404, 'not_found', undefined])

    // And one that is somehow still open is asked for the authenticator, not let in.
    await harness.db
      .update(schema.platformAuthSessions)
      .set({ secondFactor: 'email' })
      .where(eq(schema.platformAuthSessions.userId, await idOf(TWO_TABS)))
    assert.deepEqual(await refusal(await studios(token)), required('sign_in'))
    assert.deepEqual(await refusal(await setup(token, '/authenticator')), required('sign_in'))
  })

  test('AUTH-40 once enrolled, sign-in takes the authenticator or a backup code, and an emailed code no longer', async () => {
    // A sign-in under way since before the authenticator, its code already mailed.
    const first = await withPassword(ENROLLED)
    assert.equal((await setup(first, '/email-code')).status, 200)
    const waiting = await signIn(ENROLLED)
    assert.equal((await pool('/two-factor/send-otp', {}, waiting.challenge)).status, 200)
    const oldCode = mailedCode(discardedMail, ENROLLED)
    await confirmEmail(first, ENROLLED)
    const key = await showKey(first)
    assert.equal((await setup(first, '/authenticator/confirm', { code: totp(key) })).status, 200)

    const late = await pool('/two-factor/verify-otp', { code: oldCode }, waiting.challenge)
    assert.equal(late.status, 401, await late.clone().text())
    assert.equal(late.headers.get('set-auth-token'), null)

    const { token, challenge, methods } = await signIn(ENROLLED)
    await isSignedOut(token)
    assert.deepEqual(methods, ['totp'])
    const mailed = discardedMail.length
    assert.equal((await pool('/two-factor/send-otp', {}, challenge)).status, 403)
    assert.equal(discardedMail.length, mailed, 'no code is mailed')

    // "Trust this device" is not something the super portal does: the next sign-in is challenged all the same.
    const verified = await pool('/two-factor/verify-totp', { code: totp(key), trustDevice: true }, challenge)
    assert.equal(verified.status, 200, await verified.clone().text())
    assert.equal((await studios(verified.headers.get('set-auth-token')!)).status, 200)
    const cookies = verified.headers.getSetCookie().map(c => c.split(';')[0]!).join('; ')
    const trusted = await pool('/sign-in/email', { email: ENROLLED, password: HARNESS_PASSWORD }, { Cookie: cookies })
    assert.equal(((await trusted.clone().json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect, true)
    await isSignedOut(trusted.headers.get('set-auth-token'))
  })

  test('AUTH-41 a new password by mailed link neither removes two-factor nor skips it', async () => {
    const { token, key } = await enrol(FORGETFUL)
    assert.equal((await pool('/request-password-reset', { email: FORGETFUL, redirectTo: `${frontendOrigin('platform', null)}/login` }, {})).status, 200)
    const link = new URL(discardedMail.filter(m => m.to === FORGETFUL).at(-1)!.html.match(/href="([^"]*\/reset-password\/[^"]+)"/)![1]!.replaceAll('&amp;', '&'))
    const opened = await harness.app.request(link.pathname + link.search)
    const resetToken = new URL(opened.headers.get('location')!).searchParams.get('token')
    const reset = await pool('/reset-password', { token: resetToken, newPassword: 'a-new-password-for-them' })
    assert.equal(reset.status, 200, await reset.clone().text())
    assert.equal(reset.headers.get('set-auth-token'), null)
    assert.equal((await studios(token)).status, 404, 'their sessions are over')

    const after = await signIn(FORGETFUL, 'a-new-password-for-them')
    await isSignedOut(after.token)
    assert.deepEqual(after.methods, ['totp'])
    const verified = await pool('/two-factor/verify-totp', { code: totp(key) }, after.challenge)
    assert.equal((await studios(verified.headers.get('set-auth-token')!)).status, 200)
  })

  test('AUTH-42 a backup code signs in once, and new ones cost a fresh authenticator code and end the old', async () => {
    const { token, key, backupCodes } = await enrol(BACKUPS)
    const withBackup = async (code: string) => {
      const { challenge } = await signIn(BACKUPS)
      return pool('/two-factor/verify-backup-code', { code }, challenge)
    }
    const used = await withBackup(backupCodes[0]!)
    assert.equal(used.status, 200, await used.clone().text())
    assert.equal((await studios(used.headers.get('set-auth-token')!)).status, 200)
    assert.equal((await withBackup(backupCodes[0]!)).status, 401, 'a code works once')

    const regenerate = (code: string) => post('/api/v1/platform/two-factor/backup-codes', { code }, bearer(token))
    assert.deepEqual(await refusal(await regenerate(WRONG)), [400, 'invalid_otp', undefined])
    assert.deepEqual(await refusal(await regenerate(backupCodes[1]!)), [400, 'invalid_otp', undefined])
    const fresh = await regenerate(totp(key))
    assert.equal(fresh.status, 200, await fresh.clone().text())
    const { backup_codes } = (await fresh.json()) as { backup_codes: string[] }
    assert.equal((await withBackup(backupCodes[1]!)).status, 401, 'the old ones are gone')
    assert.equal((await withBackup(backup_codes[0]!)).status, 200)

    const events = await eventsAbout(BACKUPS)
    assert.equal(events.filter(kind => kind === 'backup_code_used').length, 2)
    assert.equal(events.filter(kind => kind === 'backup_codes_regenerated').length, 1)
    assert.equal(events.filter(kind => kind === 'code_failed').length, 4)
  })

  test('AUTH-43 ten wrong codes in a row are the last for a while, signing in or signed in', async () => {
    const guess = async (tries: number, attempt: () => Promise<Response>) => {
      for (let i = 0; i < tries; i++) assert.notEqual((await attempt()).status, 429, `guess ${i + 1}`)
    }
    const token = await withPassword(GUESSED)
    // The emailed code. A code allows five guesses, so a second one is asked for.
    for (let codes = 0; codes < 2; codes++) {
      assert.equal((await setup(token, '/email-code')).status, 200)
      await guess(5, () => setup(token, '/email-code/confirm', { code: WRONG }))
    }
    assert.equal((await setup(token, '/email-code')).status, 200)
    const right = mailedCode(discardedMail, GUESSED)
    const locked = await setup(token, '/email-code/confirm', { code: right })
    assert.equal(locked.status, 429, 'even the right code waits')
    assert.ok(((await locked.json()) as { retry_after: number }).retry_after > 0)

    // The authenticator, at sign-in: five guesses to a sign-in, ten to an operator.
    const { key } = await (async () => {
      const { challenge } = await signIn(GUESSED)
      assert.equal((await pool('/two-factor/send-otp', {}, challenge)).status, 200)
      const res = await pool('/two-factor/verify-otp', { code: mailedCode(discardedMail, GUESSED) }, challenge)
      const session = res.headers.get('set-auth-token')!
      // Signed in afresh, but the same operator: the wait is theirs, not the session's.
      assert.equal((await setup(session, '/authenticator/confirm', { code: '123456' })).status, 429)
      return { key: await showKey(session) }
    })()
    await harness.db
      .update(schema.platformAuthTwoFactors)
      .set({ verified: true })
      .where(eq(schema.platformAuthTwoFactors.userId, await idOf(GUESSED)))
    for (let signIns = 0; signIns < 2; signIns++) {
      const { challenge } = await signIn(GUESSED)
      await guess(5, () => pool('/two-factor/verify-totp', { code: WRONG }, challenge))
    }
    const { challenge } = await signIn(GUESSED)
    assert.equal((await pool('/two-factor/verify-totp', { code: totp(key) }, challenge)).status, 429)
  })

  test('AUTH-44 the reset command clears one operator, says so in the log, and their next sign-in sets up again', async () => {
    const { resetOperatorTwoFactor } = await import('../services/auth/operator-two-factor-reset-cli')
    const bystander = await enrol(BYSTANDER)
    const before = await enrol(LOST_PHONE)
    const underWay = await signIn(LOST_PHONE)

    await assert.rejects(resetOperatorTwoFactor(operatorAddress('nobody')), /no super portal operator/)
    assert.deepEqual(await resetOperatorTwoFactor(LOST_PHONE.toUpperCase()), { sessionsEnded: 1 })
    assert.equal((await studios(bystander.token)).status, 200, 'nobody else was touched')
    assert.equal((await studios(before.token)).status, 404)
    const stale = await pool('/two-factor/verify-totp', { code: totp(before.key) }, underWay.challenge)
    assert.equal(stale.headers.get('set-auth-token'), null, 'a sign-in under way ends too')
    assert.equal((await eventsAbout(LOST_PHONE)).filter(kind => kind === 'two_factor_reset').length, 1)

    // Not a way in: the password still has to be joined by a code to their inbox.
    const token = await withPassword(LOST_PHONE)
    assert.deepEqual(await refusal(await studios(token)), required('confirm_email'))
    const renewed = await (async () => {
      await confirmEmail(token, LOST_PHONE)
      const key = await showKey(token)
      assert.notEqual(key, before.key)
      return setup(token, '/authenticator/confirm', { code: totp(key) })
    })()
    assert.equal(renewed.status, 200)
    assert.equal((await studios(token)).status, 200)
  })
})
