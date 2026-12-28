import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, mock, test } from 'node:test'
import { eq, inArray, like } from 'drizzle-orm'
import {
  admitAnonymous,
  forgetAnonymousBudgets,
  INBOX_LIMITS,
  PLATFORM_MAIL_LIMITS,
  SIGN_UP_LIMITS,
} from '../services/auth/anonymous-gate'
import { AUTH_EMAIL_RATE_LIMITS, AUTH_RATE_LIMITS } from '../services/auth/rate-limit'
import {
  frontendOrigin,
  HARNESS_PASSWORD,
  harnessAddress,
  integrationTestsEnabled,
  SKIP_REASON,
  startTestApp,
  type TestApp,
} from './harness'

/**
 * Two things per-studio logins need before the auth tables go behind
 * Row-Level Security:
 *
 *   - A set-password link opened from an inbox carries no studio, so the GET it
 *     lands on runs outside any Tenant context — where a token lookup would find
 *     nothing. It makes none: it checks the callback is one of our frontends and
 *     hands the token over. The page's POST, inside the studio's context, is
 *     where the token is judged.
 *   - A budget kept per email is kept per studio and email, so attempts at one
 *     studio do not spend the same address's budget at another.
 */
describe('reset link from the inbox, and per-studio email budgets', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let discardedMail!: typeof import('../lib/mailer').discardedMail
  let one!: { id: string; slug: string }
  let two!: { id: string; slug: string }

  const run = Date.now().toString(36)
  const DOMAIN = `reset-budgets-${run}.test`
  const at = (name: string) => `${name}@${DOMAIN}`
  const PASSWORD = 'a password of their own'

  const headersAt = (pool: 'client' | 'staff', tenant: { slug: string }): Record<string, string> => ({
    'Content-Type': 'application/json',
    'X-Tenant-Slug': tenant.slug,
    Origin: frontendOrigin(pool, tenant),
    // A fresh address per request, so only the per-email budgets are in play.
    'X-Forwarded-For': harnessAddress(),
  })

  const post = (pool: 'client' | 'staff', path: string, tenant: { slug: string }, body: unknown) =>
    harness.app.request(path, { method: 'POST', headers: headersAt(pool, tenant), body: JSON.stringify(body) })

  /** Open a reset link the way a mail client does: a bare GET, no studio, no Origin. */
  const openFromInbox = (pool: 'client' | 'staff', token: string, callbackURL: string | null) => {
    const query = callbackURL === null ? '' : `?callbackURL=${encodeURIComponent(callbackURL)}`
    return harness.app.request(`/api/v1/auth/${pool}/reset-password/${token}${query}`)
  }

  const mailsTo = (email: string) => discardedMail.filter(m => m.to === email)

  /** Follow the newest link mailed to `email` from the inbox, to the token the frontend is handed. */
  const tokenFromInbox = async (pool: 'client' | 'staff', email: string, landsOn: string) => {
    const mail = mailsTo(email).at(-1)
    assert.ok(mail, `no mail was sent to ${email}`)
    const href = mail.html.match(/href="([^"]*\/reset-password\/[^"]+)"/)?.[1]
    assert.ok(href, 'the message carries no set-password link')
    const link = new URL(href.replace(/&amp;/g, '&'))
    assert.equal(link.pathname.startsWith(`/api/v1/auth/${pool}/reset-password/`), true, link.pathname)
    const opened = await harness.app.request(link.pathname + link.search)
    assert.equal(opened.status, 302, await opened.clone().text())
    const location = new URL(opened.headers.get('location')!)
    assert.equal(location.pathname, landsOn)
    const token = location.searchParams.get('token')
    assert.ok(token, `the link handed over no token: ${location}`)
    return token
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    ;({ discardedMail } = await import('../lib/mailer'))
    ;({ one, two } = harness.tenants)
  })

  after(async () => {
    if (!harness) return
    await harness.db.delete(schema.staffUsers).where(like(schema.staffUsers.email, `%@${DOMAIN}`))
    await harness.db.delete(schema.clients).where(like(schema.clients.email, `%@${DOMAIN}`))
    await harness.db.delete(schema.emailLog).where(like(schema.emailLog.recipientEmail, `%@${DOMAIN}`))
    const staffAuth = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(like(schema.staffAuthUsers.email, `%@${DOMAIN}`))
    if (staffAuth.length) {
      await harness.db.delete(schema.staffAuthUsers).where(
        inArray(
          schema.staffAuthUsers.id,
          staffAuth.map(u => u.id),
        ),
      )
    }
    await harness.db.delete(schema.clientAuthUsers).where(like(schema.clientAuthUsers.email, `%@${DOMAIN}`))
    await harness.db.delete(schema.platformAuthUsers).where(like(schema.platformAuthUsers.email, `%@${DOMAIN}`))
    await harness.close()
  })

  for (const [pool, page] of [
    ['client', '/set-password'],
    ['staff', '/login'],
  ] as const) {
    test(`AUTH-16 a ${pool} reset link opened from the inbox hands its token to an allowed frontend, looking nothing up`, async () => {
      // A token no pool ever issued: a lookup would have turned it away here.
      const token = randomUUID()
      const callback = `${frontendOrigin(pool, one)}${page}?from=mail`
      const opened = await openFromInbox(pool, token, callback)
      assert.equal(opened.status, 302, await opened.clone().text())
      const location = new URL(opened.headers.get('location')!)
      assert.equal(location.origin, frontendOrigin(pool, one))
      assert.equal(location.pathname, page)
      assert.equal(location.searchParams.get('token'), token)
      assert.equal(location.searchParams.get('from'), 'mail', "the callback's own query survives")
    })

    test(`AUTH-17 a ${pool} reset link whose callback is not one of our frontends is refused, with no redirect`, async () => {
      for (const callback of [
        'https://evil.example/set-password',
        `${frontendOrigin(pool, one)}.evil.example/set-password`,
        '/set-password',
        'javascript:alert(1)',
        null,
      ]) {
        const opened = await openFromInbox(pool, randomUUID(), callback)
        assert.equal(opened.status, 403, `${callback}: ${await opened.clone().text()}`)
        assert.equal(opened.headers.get('location'), null, `${callback} was redirected`)
        assert.equal(((await opened.json()) as { error?: string }).error, 'origin_not_allowed')
      }
    })
  }

  test('AUTH-16 a member sets their password through a link opened from the inbox; a made-up token is refused', async () => {
    const email = at('member-link')
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    const authUserId = await ensureAuthUser(harness.db, 'client', { tenantId: one.id, email, name: 'Linked Member' })
    await harness.db
      .insert(schema.clients)
      .values({ tenantId: one.id, authUserId, email, name: 'Linked Member', phone: '+6590000000', status: 'active' })

    const step = await post('client', '/api/v1/public/members/sign-in-step', one, { email })
    assert.equal(step.status, 200, await step.clone().text())
    const token = await tokenFromInbox('client', email, '/set-password')

    const made = await post('client', '/api/v1/public/members/set-password', one, { token: randomUUID(), password: PASSWORD })
    assert.equal(made.status, 400, await made.clone().text())
    assert.equal(((await made.json()) as { error?: string }).error, 'invalid_token')

    const set = await post('client', '/api/v1/public/members/set-password', one, { token, password: PASSWORD })
    assert.equal(set.status, 200, await set.clone().text())
    assert.ok(((await set.json()) as { token?: string }).token, 'setting the password signs the member in')
  })

  test('AUTH-16 staff set their password through a link opened from the inbox; a made-up or expired token is refused', async () => {
    const email = at('staff-link')
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    const authUserId = await ensureAuthUser(harness.db, 'staff', { tenantId: one.id, email, name: 'Linked Staff' })
    await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: one.id, email, name: 'Linked Staff', role: 'admin', status: 'active', authUserId })

    const step = await post('staff', '/api/v1/public/staff/sign-in-step', one, { email })
    assert.equal(step.status, 200, await step.clone().text())
    const token = await tokenFromInbox('staff', email, '/login')

    const made = await post('staff', '/api/v1/auth/staff/reset-password', one, { token: randomUUID(), newPassword: PASSWORD })
    assert.equal(made.status, 400, await made.clone().text())

    // An expired link got through the GET too: the POST is what refuses it.
    await harness.db
      .update(schema.staffAuthVerifications)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.staffAuthVerifications.identifier, `reset-password:${token}`))
    const expired = await post('staff', '/api/v1/auth/staff/reset-password', one, { token, newPassword: PASSWORD })
    assert.equal(expired.status, 400, await expired.clone().text())

    const again = await post('staff', '/api/v1/public/staff/sign-in-step', one, { email })
    assert.equal(again.status, 200, await again.clone().text())
    const fresh = await tokenFromInbox('staff', email, '/login')
    const set = await post('staff', '/api/v1/auth/staff/reset-password', one, { token: fresh, newPassword: PASSWORD })
    assert.equal(set.status, 200, await set.clone().text())
    const signedIn = await post('staff', '/api/v1/auth/staff/sign-in/email', one, { email, password: PASSWORD })
    assert.equal(signedIn.status, 200, await signedIn.clone().text())
  })

  const { linkRequest, signInAttempt, signInStep, staffSignInAttempt, codeRequest } = AUTH_EMAIL_RATE_LIMITS

  /** A call to a pool from a fresh address, with no studio on the platform pool. */
  const onPool = (pool: 'client' | 'staff' | 'platform', path: string, body: unknown, address = harnessAddress()) =>
    harness.app.request(`/api/v1/auth/${pool}${path}`, {
      method: 'POST',
      headers:
        pool === 'platform'
          ? { 'Content-Type': 'application/json', Origin: frontendOrigin('platform', null), 'X-Forwarded-For': address }
          : { ...headersAt(pool, one), 'X-Forwarded-For': address },
      body: JSON.stringify(body),
    })

  for (const [pool, page] of [
    ['client', '/set-password'],
    ['staff', '/login'],
    ['platform', '/login'],
  ] as const) {
    test(`AUTH-27 a ${pool} password reset signs every device out, and the new password signs in`, async () => {
      const email = at(`reset-${pool}`)
      const tenant = pool === 'platform' ? null : one
      const devices = [await harness.signInAs(pool, email, tenant), await harness.signInAs(pool, email, tenant)]
      const signedIn = async (headers: Record<string, string>) => {
        const res = await harness.app.request(`/api/v1/auth/${pool}/get-session`, { headers })
        return ((await res.json()) as { user?: { email: string } } | null)?.user?.email ?? null
      }
      for (const device of devices) assert.equal(await signedIn(device), email)

      // The link is mailed only to a member or staff member of the studio, so they are one.
      if (pool === 'client') {
        const [user] = await harness.db.select().from(schema.clientAuthUsers).where(eq(schema.clientAuthUsers.email, email))
        await harness.db
          .insert(schema.clients)
          .values({ tenantId: one.id, authUserId: user!.id, email, name: 'Reset', phone: '+6590000000', status: 'active' })
      }
      if (pool === 'staff') {
        const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
        await harness.db
          .insert(schema.staffUsers)
          .values({ tenantId: one.id, authUserId: user!.id, email, name: 'Reset', role: 'admin', status: 'active' })
      }
      const asked = await onPool(pool, '/request-password-reset', { email, redirectTo: `${frontendOrigin(pool, tenant)}${page}` })
      assert.equal(asked.status, 200, await asked.clone().text())
      const token = mailsTo(email).at(-1)!.html.match(/\/reset-password\/([^?"'\s<]+)/)![1]!
      const reset = await onPool(pool, '/reset-password', { token, newPassword: PASSWORD })
      assert.equal(reset.status, 200, await reset.clone().text())

      for (const device of devices) assert.equal(await signedIn(device), null, 'a device outlived the reset')
      const again = await onPool(pool, '/sign-in/email', { email, password: PASSWORD })
      assert.equal(again.status, 200, await again.clone().text())
      const { Authorization: _, ...from } = devices[0]!
      assert.equal(await signedIn({ ...from, Authorization: `Bearer ${again.headers.get('set-auth-token')}` }), email)
    })
  }

  for (const pool of ['staff', 'platform'] as const) {
    test(`AUTH-28 guesses at one ${pool} password are limited per email, from however many addresses`, async () => {
      const email = at(`guessed-${pool}`)
      await harness.signInAs(pool, email, pool === 'platform' ? null : one)
      const attempt = (password: string) => onPool(pool, '/sign-in/email', { email, password })

      for (let i = 0; i < staffSignInAttempt.max; i++) assert.equal((await attempt('not the password')).status, 401, `guess ${i + 1}`)
      const refused = await attempt(HARNESS_PASSWORD)
      assert.equal(refused.status, 429, 'the right password is refused too, once the guesses are spent')
      assert.equal(refused.headers.get('set-auth-token'), null)

      // Throws unless it signs in: another email is not held back.
      await harness.signInAs(pool, at(`not-guessed-${pool}`), pool === 'platform' ? null : one)
      if (pool === 'staff') {
        const elsewhere = await post('staff', '/api/v1/auth/staff/sign-in/email', two, { email, password: 'not it' })
        assert.equal(elsewhere.status, 401, 'the budget at the other studio is untouched')
      }
    })

    test(`AUTH-28 a ${pool} sign-in that succeeds gives the attempts back`, async () => {
      const email = at(`often-${pool}`)
      await harness.signInAs(pool, email, pool === 'platform' ? null : one)
      for (let i = 0; i < staffSignInAttempt.max + 5; i++) {
        const res = await onPool(pool, '/sign-in/email', { email, password: HARNESS_PASSWORD })
        assert.equal(res.status, 200, `sign-in ${i + 1}: ${await res.clone().text()}`)
      }
    })
  }

  const askForCode = (tenant: { slug: string }, email: string, address = harnessAddress()) =>
    harness.app.request('/api/v1/auth/client/email-otp/send-verification-otp', {
      method: 'POST',
      headers: { ...headersAt('client', tenant), 'X-Forwarded-For': address },
      body: JSON.stringify({ email, type: 'sign-in' }),
    })

  test('AUTH-29 sign-up codes are limited per email, from however many addresses', async () => {
    const email = at('coded')
    for (let i = 0; i < codeRequest.max; i++) assert.equal((await askForCode(one, email)).status, 200, `code ${i + 1}`)
    assert.equal((await askForCode(one, email)).status, 429)
    assert.equal(mailsTo(email).length, codeRequest.max, 'a refused request mails nothing')
    assert.equal((await askForCode(two, email)).status, 200, 'the budget at two is untouched')
  })

  test('AUTH-29 one address is mailed only so many codes a day, whoever they are for', async () => {
    const address = harnessAddress()
    const perDay = SIGN_UP_LIMITS.codes.address.max
    forgetAnonymousBudgets()
    // Paced to the per-minute limit, as a front desk signing a queue of people up is.
    mock.timers.enable({ apis: ['Date'], now: Date.now() })
    try {
      for (let i = 0; i < perDay; i++) {
        if (i > 0 && i % AUTH_RATE_LIMITS.codeRequest.max === 0) mock.timers.tick(AUTH_RATE_LIMITS.codeRequest.window * 1000)
        const res = await askForCode(two, at(`queue-${i}`), address)
        assert.equal(res.status, 200, `code ${i + 1}: ${await res.clone().text()}`)
      }
      mock.timers.tick(AUTH_RATE_LIMITS.codeRequest.window * 1000)
      const refused = await askForCode(two, at('queue-last'), address)
      assert.equal(refused.status, 429)
      assert.equal(mailsTo(at('queue-last')).length, 0)
      assert.equal((await askForCode(one, at('queue-elsewhere'), address)).status, 429, 'at any studio')
      assert.equal((await askForCode(two, at('queue-last'))).status, 200, 'another address is not held back')
    } finally {
      mock.timers.reset()
      forgetAnonymousBudgets()
    }
  })

  test("AUTH-33 when the platform's anonymous mail is spent, codes stop with one log line, and existing users still get in", async () => {
    forgetAnonymousBudgets()
    const member = at('already-in')
    await harness.signInAs('client', member, one)
    try {
      for (let i = 0; i < PLATFORM_MAIL_LIMITS.codes.hour; i++) {
        const refused = await admitAnonymous('send_code', { tenantId: `t-${i}`, address: harnessAddress(), email: at(`spent-${i}`) })
        assert.equal(refused, null)
      }
      harness.logs.clear()
      for (let i = 0; i < 3; i++) assert.equal((await askForCode(one, at(`late-${i}`))).status, 429)
      assert.equal(mailsTo(at('late-0')).length, 0)
      const reached = harness.logs.lines().filter(l => l.level === 'warn' && l.code === 'anonymous_limit_reached')
      assert.equal(reached.length, 1, JSON.stringify(reached))
      assert.equal(reached[0]!.limit, 'codes|hour')

      const signedIn = await onPool('client', '/sign-in/email', { email: member, password: HARNESS_PASSWORD })
      assert.equal(signedIn.status, 200)
      const link = await onPool('client', '/request-password-reset', {
        email: member,
        redirectTo: `${frontendOrigin('client', one)}/set-password`,
      })
      assert.equal(link.status, 200, await link.clone().text())
    } finally {
      forgetAnonymousBudgets()
    }
  })

  test('AUTH-32 one inbox is mailed only so much an hour by codes, links and invitations together', async () => {
    forgetAnonymousBudgets()
    const { inviteAdmin, resendInvitation } = await import('../services/auth/invitations')
    const { withTenant } = await import('../db')
    const email = at('flooded')
    const adminEmail = at('inviter')
    await harness.signInAs('staff', adminEmail, one)
    const [login] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, adminEmail))
    const [inviter] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: one.id, email: adminEmail, name: 'Inviter', role: 'admin', status: 'active', authUserId: login!.id })
      .returning()

    // Codes at both studios, and links on both pools: every one counts against the one inbox.
    const answers: number[] = []
    for (let i = 0; i < INBOX_LIMITS.anonymous + 4; i++) {
      const tenant = i % 2 ? one : two
      const res =
        i % 4 < 2
          ? await askForCode(tenant, email)
          : await post('staff', '/api/v1/auth/staff/request-password-reset', tenant, {
              email,
              redirectTo: `${frontendOrigin('staff', tenant)}/login`,
            })
      answers.push(res.status)
    }
    assert.equal(answers.filter(s => s === 200).length, INBOX_LIMITS.anonymous, `${answers}`)

    // An admin's invitation still goes, and resending it ends at the inbox's own limit.
    const invitation = await withTenant(one.id, () => inviteAdmin({ tenantId: one.id, email, invitedByStaffId: inviter!.id }))
    const resend = () => withTenant(one.id, () => resendInvitation(one.id, invitation.id, inviter!.id))
    for (let i = INBOX_LIMITS.anonymous + 1; i < INBOX_LIMITS.all; i++) await resend()
    await assert.rejects(resend(), { message: 'too_many_requests' })
    const invitations = mailsTo(email).filter(m => /invite_token=/.test(m.html))
    assert.equal(invitations.length, INBOX_LIMITS.all - INBOX_LIMITS.anonymous)
    await harness.db.delete(schema.staffInvitations).where(eq(schema.staffInvitations.email, email))
    forgetAnonymousBudgets()
  })

  test('AUTH-31 the access log names the reset route and never the token in it', async () => {
    const token = randomUUID()
    harness.logs.clear()
    await openFromInbox('client', token, `${frontendOrigin('client', one)}/set-password`)
    await openFromInbox('staff', token, null)
    await harness.app.request(`/api/v1/auth/platform/reset-password/${token}?callbackURL=x`)
    const lines = harness.logs.lines()
    assert.deepEqual(
      lines.filter(l => l.msg === 'request').map(l => l.path),
      ['client', 'staff', 'platform'].map(pool => `/api/v1/auth/${pool}/reset-password/[redacted]`),
    )
    assert.ok(!JSON.stringify(lines).includes(token))
  })

  test("AUTH-18 spending an email's password attempts at one studio leaves its budget at another", async () => {
    const email = at('guessed')
    const attempt = (tenant: { slug: string }) =>
      post('client', '/api/v1/auth/client/sign-in/email', tenant, { email, password: 'not the password' })

    for (let i = 0; i < signInAttempt.max; i++) assert.notEqual((await attempt(one)).status, 429, `attempt ${i + 1} at one`)
    assert.equal((await attempt(one)).status, 429, 'the budget at one is spent')
    assert.notEqual((await attempt(two)).status, 429, 'the budget at two is untouched')
  })

  test("AUTH-18 spending an email's member sign-in step at one studio leaves its budget at another", async () => {
    // With a password at each, so the step answers `password` and asks the pool for no link.
    const email = at('stepped')
    await harness.signInAs('client', email, one)
    await harness.signInAs('client', email, two)
    const step = (tenant: { slug: string }) => post('client', '/api/v1/public/members/sign-in-step', tenant, { email })

    for (let i = 0; i < signInStep.max; i++) assert.equal((await step(one)).status, 200, `step ${i + 1} at one`)
    assert.equal((await step(one)).status, 429, 'the budget at one is spent')
    assert.equal((await step(two)).status, 200, 'the budget at two is untouched')
  })

  test("AUTH-18 spending an email's member link budget at one studio leaves its budget at another", async () => {
    // A member at each with no password, so every step asks the pool for a set-password link.
    const email = at('linked-twice')
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    for (const tenant of [one, two]) {
      const authUserId = await ensureAuthUser(harness.db, 'client', { tenantId: tenant.id, email, name: 'Linked Twice' })
      await harness.db
        .insert(schema.clients)
        .values({ tenantId: tenant.id, authUserId, email, name: 'Linked Twice', phone: '+6590000000', status: 'active' })
    }
    const step = (tenant: { slug: string }) => post('client', '/api/v1/public/members/sign-in-step', tenant, { email })

    for (let i = 0; i < linkRequest.max; i++) assert.equal((await step(one)).status, 200, `step ${i + 1} at one`)
    assert.equal((await step(one)).status, 429, 'the link budget at one is spent')
    assert.equal((await step(two)).status, 200, 'the link budget at two is untouched')
  })

  test("AUTH-18 spending an email's staff link budget at one studio still mails its link at another", async () => {
    const email = at('staff-twice')
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    // Staff at both studios, with a login at each.
    for (const tenant of [one, two]) {
      const authUserId = await ensureAuthUser(harness.db, 'staff', { tenantId: tenant.id, email, name: 'Staff Twice' })
      await harness.db
        .insert(schema.staffUsers)
        .values({ tenantId: tenant.id, email, name: 'Staff Twice', role: 'admin', status: 'active', authUserId })
    }
    const step = async (tenant: { slug: string }) => {
      const res = await post('staff', '/api/v1/public/staff/sign-in-step', tenant, { email })
      assert.equal(res.status, 200, await res.clone().text())
    }

    for (let i = 0; i < linkRequest.max; i++) await step(one)
    assert.equal(mailsTo(email).length, linkRequest.max)
    await step(one)
    assert.equal(mailsTo(email).length, linkRequest.max, 'the link budget at one is spent')
    await step(two)
    assert.equal(mailsTo(email).length, linkRequest.max + 1, 'the link budget at two is untouched')
  })
})
