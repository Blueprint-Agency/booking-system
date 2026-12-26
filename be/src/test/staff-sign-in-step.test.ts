import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, inArray, like } from 'drizzle-orm'
import {
  frontendOrigin,
  harnessAddress,
  HARNESS_PASSWORD,
  integrationTestsEnabled,
  SKIP_REASON,
  startTestApp,
  type TestApp,
} from './harness'

/**
 * The studio portal's email-first sign-in, and a reset that accepts a pending
 * invitation.
 *
 * The case this exists for: a person who is already staff at one studio is made
 * the first admin of another. Logins are per studio, so their password at
 * the first studio does not sign in at the new one; the email step mails them the
 * new studio's set-password link, and following it accepts the invitation.
 */
describe('staff email-first sign-in', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let discardedMail!: typeof import('../lib/mailer').discardedMail
  let one!: { id: string; slug: string }
  let two!: { id: string; slug: string }

  const run = Date.now().toString(36)
  const DOMAIN = `staff-step-${run}.test`
  const at = (name: string) => `${name}@${DOMAIN}`
  const NEW_PASSWORD = 'a password of their own'

  const portalHeaders = (tenant: { slug: string }): Record<string, string> => ({
    'X-Tenant-Slug': tenant.slug,
    Origin: frontendOrigin('staff', tenant),
    'X-Forwarded-For': harnessAddress(),
  })

  const post = (path: string, tenant: { slug: string }, body: unknown) =>
    harness.app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...portalHeaders(tenant) },
      body: JSON.stringify(body),
    })

  const expectStatus = async (res: Response, status: number) => {
    const body = await res.text()
    assert.equal(res.status, status, body)
    return body ? (JSON.parse(body) as Record<string, unknown>) : {}
  }

  const step = async (tenant: { slug: string }, email: string) =>
    expectStatus(await post('/api/v1/public/staff/sign-in-step', tenant, { email }), 200)

  const mailsTo = (email: string) => discardedMail.filter(m => m.to === email)

  /** The reset token in the newest set-password link mailed to `email`. */
  const resetTokenFor = (email: string) => {
    const mail = mailsTo(email).at(-1)
    assert.ok(mail, `no mail was sent to ${email}`)
    const match = mail.html.match(/\/reset-password\/([^?"'\s<]+)/)
    assert.ok(match, 'the message carries no set-password link')
    return match[1]!
  }

  const resetPassword = async (tenant: { slug: string }, token: string) =>
    expectStatus(
      await post('/api/v1/auth/staff/reset-password', tenant, { token, newPassword: NEW_PASSWORD }),
      200,
    )

  /** Sign in with `password` at `tenant` and read `/portal/auth/me` with the session. */
  const meAfterSignIn = async (tenant: { slug: string }, email: string, password: string) => {
    const signedIn = await post('/api/v1/auth/staff/sign-in/email', tenant, { email, password })
    assert.equal(signedIn.status, 200, await signedIn.clone().text())
    const token = signedIn.headers.get('set-auth-token')
    assert.ok(token)
    return harness.app.request('/api/v1/portal/auth/me', {
      headers: { ...portalHeaders(tenant), Authorization: `Bearer ${token}` },
    })
  }

  /** The person's login at `tenant` — logins are per studio — with the harness password or none. */
  const authUserId = async (email: string, withPassword: boolean, tenant: { id: string; slug: string } = one) => {
    const { ensureAuthUser } = await import('../services/auth/auth-users')
    if (withPassword) await harness.signInAs('staff', email, tenant)
    return ensureAuthUser(harness.db, 'staff', { tenantId: tenant.id, email, name: email.split('@')[0]! })
  }

  const staffRow = async (tenantId: string, email: string) => {
    const [row] = await harness.db
      .select()
      .from(schema.staffUsers)
      .where(and(eq(schema.staffUsers.tenantId, tenantId), eq(schema.staffUsers.email, email)))
    return row ?? null
  }

  const invitationStatus = async (staffUserId: string) => {
    const [row] = await harness.db
      .select({ status: schema.staffInvitations.status })
      .from(schema.staffInvitations)
      .where(eq(schema.staffInvitations.staffUserId, staffUserId))
    return row?.status ?? null
  }

  /** A staff row at `tenant`, with a pending invitation when `pending`. */
  const staffAt = async (
    tenant: { id: string },
    email: string,
    userId: string,
    status: 'active' | 'pending',
    invitationExpiresInMs = 7 * 24 * 60 * 60 * 1000,
  ) => {
    const [row] = await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: tenant.id, email, name: email.split('@')[0]!, role: 'admin', status, authUserId: userId })
      .returning()
    if (status === 'pending') {
      await harness.db.insert(schema.staffInvitations).values({
        tenantId: tenant.id,
        email,
        role: 'admin',
        token: randomUUID(),
        expiresAt: new Date(Date.now() + invitationExpiresInMs),
        staffUserId: row!.id,
      })
    }
    return row!
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    ;({ discardedMail } = await import('../lib/mailer'))
    ;({ one, two } = harness.tenants)
  })

  after(async () => {
    if (!harness) return
    const staff = await harness.db
      .select({ id: schema.staffUsers.id })
      .from(schema.staffUsers)
      .where(like(schema.staffUsers.email, `%@${DOMAIN}`))
    const ids = staff.map(s => s.id)
    if (ids.length) {
      await harness.db.delete(schema.staffInvitations).where(inArray(schema.staffInvitations.staffUserId, ids))
      await harness.db.delete(schema.staffUsers).where(inArray(schema.staffUsers.id, ids))
    }
    await harness.db.delete(schema.emailLog).where(like(schema.emailLog.recipientEmail, `%@${DOMAIN}`))
    await harness.db.delete(schema.staffAuthUsers).where(like(schema.staffAuthUsers.email, `%@${DOMAIN}`))
    await harness.close()
  })

  test('active staff with a password are asked for it, and nothing is mailed', async () => {
    const email = at('active')
    await staffAt(one, email, await authUserId(email, true), 'active')

    assert.deepEqual(await step(one, email), { next: 'password' })
    assert.equal(mailsTo(email).length, 0)
  })

  test('staff with no password are mailed the link, and it signs them in', async () => {
    // Imported staff: active, with an account and no password.
    const email = at('no-password')
    await staffAt(one, email, await authUserId(email, false), 'active')

    assert.deepEqual(await step(one, email), { next: 'link_sent' })
    await resetPassword(one, resetTokenFor(email))
    assert.equal((await meAfterSignIn(one, email, NEW_PASSWORD)).status, 200)
  })

  test('a pending invitee with no password is mailed the link, and the reset accepts the invitation', async () => {
    const email = at('invitee')
    const staff = await staffAt(one, email, await authUserId(email, false), 'pending')

    assert.deepEqual(await step(one, email), { next: 'link_sent' })
    await resetPassword(one, resetTokenFor(email))

    assert.equal((await staffRow(one.id, email))?.status, 'active')
    assert.equal(await invitationStatus(staff.id), 'accepted')
    assert.equal((await meAfterSignIn(one, email, NEW_PASSWORD)).status, 200)
  })

  test('staff elsewhere, pending here, are mailed the link for a password here', async () => {
    const email = at('first-admin')
    await staffAt(one, email, await authUserId(email, true), 'active')
    const pending = await staffAt(two, email, await authUserId(email, false, two), 'pending')

    // Their password at studio one is studio one's: it does not sign in at two.
    const refused = await post('/api/v1/auth/staff/sign-in/email', two, { email, password: HARNESS_PASSWORD })
    assert.equal(refused.status, 401, await refused.text())

    assert.deepEqual(await step(two, email), { next: 'link_sent' })
    await resetPassword(two, resetTokenFor(email))

    assert.equal((await staffRow(two.id, email))?.status, 'active')
    assert.equal(await invitationStatus(pending.id), 'accepted')
    assert.equal((await meAfterSignIn(two, email, NEW_PASSWORD)).status, 200)
    assert.equal((await meAfterSignIn(one, email, HARNESS_PASSWORD)).status, 200, "studio one's password is unchanged")
    assert.deepEqual(await step(two, email), { next: 'password' }, 'arrived: the password is asked for now')
  })

  test('"Forgot password" on a pending account accepts the invitation too', async () => {
    const email = at('forgot')
    await staffAt(one, email, await authUserId(email, true), 'active')
    await staffAt(two, email, await authUserId(email, false, two), 'pending')

    await expectStatus(
      await post('/api/v1/auth/staff/request-password-reset', two, {
        email,
        redirectTo: `${frontendOrigin('staff', two)}/login`,
      }),
      200,
    )
    await resetPassword(two, resetTokenFor(email))
    assert.equal((await staffRow(two.id, email))?.status, 'active')
  })

  test('an expired invitation is mailed no link, and a reset does not revive it', async () => {
    const email = at('expired')
    await staffAt(one, email, await authUserId(email, true), 'active')
    const staff = await staffAt(two, email, await authUserId(email, false, two), 'pending', -60_000)

    // Not arrived, and no password here: nothing is mailed until an admin resends.
    assert.deepEqual(await step(two, email), { next: 'link_sent' })
    assert.equal(mailsTo(email).length, 0)

    // "Forgot password" still resets it, but does not accept a lapsed invitation.
    await expectStatus(
      await post('/api/v1/auth/staff/request-password-reset', two, {
        email,
        redirectTo: `${frontendOrigin('staff', two)}/login`,
      }),
      200,
    )
    await resetPassword(two, resetTokenFor(email))
    assert.equal((await staffRow(two.id, email))?.status, 'pending')
    assert.equal(await invitationStatus(staff.id), 'pending')
  })

  test('an invitation past its expiry on the app clock is mailed no link, and a reset does not accept it', async () => {
    const email = at('expired-by-clock')
    await staffAt(one, email, await authUserId(email, true), 'active')
    // Good for a week on the wall clock; the app is standing eight days on.
    const staff = await staffAt(two, email, await authUserId(email, false, two), 'pending')
    harness.clock.set(new Date(Date.now() + 8 * 24 * 60 * 60 * 1000))
    try {
      assert.deepEqual(await step(two, email), { next: 'link_sent' })
      assert.equal(mailsTo(email).length, 0)

      await expectStatus(
        await post('/api/v1/auth/staff/request-password-reset', two, {
          email,
          redirectTo: `${frontendOrigin('staff', two)}/login`,
        }),
        200,
      )
      await resetPassword(two, resetTokenFor(email))
      assert.equal((await staffRow(two.id, email))?.status, 'pending')
      assert.equal(await invitationStatus(staff.id), 'pending')
    } finally {
      harness.clock.reset()
    }
  })

  test('a spent link budget answers exactly as an unspent one', async () => {
    const email = at('budget')
    await staffAt(one, email, await authUserId(email, false), 'pending')

    for (let i = 0; i < 4; i++) assert.deepEqual(await step(one, email), { next: 'link_sent' })
    assert.equal(mailsTo(email).length, 3, 'three links per email per window, and no refusal to tell them apart')
  })

  const forgotPassword = async (tenant: { slug: string }, email: string) =>
    expectStatus(
      await post('/api/v1/auth/staff/request-password-reset', tenant, {
        email,
        redirectTo: `${frontendOrigin('staff', tenant)}/login`,
      }),
      200,
    )

  /** The email step tells this address it is not registered at `tenant`. */
  const assertNotRegistered = async (tenant: { slug: string }, email: string) => {
    const body = await expectStatus(await post('/api/v1/public/staff/sign-in-step', tenant, { email }), 404)
    assert.equal(body.error, 'account_not_found')
  }

  test('STF-58 an outsider who tries the sign-in form, "Forgot password" and sign-up is told they are not registered, mailed nothing and gets no account', async () => {
    const outsider = at('outsider')
    await assertNotRegistered(one, outsider)
    await forgotPassword(one, outsider)
    const signUp = await post('/api/v1/auth/staff/sign-up/email', one, {
      email: outsider,
      password: NEW_PASSWORD,
      name: 'Outsider',
    })
    assert.ok(signUp.status >= 400 && signUp.status < 500, await signUp.clone().text())

    assert.equal(mailsTo(outsider).length, 0)
    assert.equal(await staffRow(one.id, outsider), null)
    const logins = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(eq(schema.staffAuthUsers.email, outsider))
    assert.deepEqual(logins, [])
  })

  test('STF-59 archived and deleted staff are not registered at the email step, and "Forgot password" mails them no link', async () => {
    const current = at('stayed')
    await staffAt(one, current, await authUserId(current, true), 'active')
    const answer = await forgotPassword(one, current)
    assert.equal(mailsTo(current).length, 1, 'staff who are still here get theirs')

    const email = at('left')
    const staff = await staffAt(one, email, await authUserId(email, true), 'active')
    const setStaff = (values: Partial<typeof schema.staffUsers.$inferInsert>) =>
      harness.db.update(schema.staffUsers).set(values).where(eq(schema.staffUsers.id, staff.id))

    await setStaff({ status: 'archived', archivedAt: new Date() })
    assert.deepEqual(await forgotPassword(one, email), answer)
    await assertNotRegistered(one, email)
    assert.equal(mailsTo(email).length, 0, 'archived')

    await setStaff({ deletedAt: new Date() })
    assert.deepEqual(await forgotPassword(one, email), answer)
    await assertNotRegistered(one, email)
    assert.equal(mailsTo(email).length, 0, 'deleted')
  })

  test('STF-62 an archive that commits while the invitee is resetting their password wins', async () => {
    const email = at('archived-mid-reset')
    const staff = await staffAt(one, email, await authUserId(email, false), 'pending')
    assert.deepEqual(await step(one, email), { next: 'link_sent' })
    const token = resetTokenFor(email)

    let resetting!: Promise<unknown>
    await harness.db.transaction(async tx => {
      await tx.update(schema.staffUsers).set({ status: 'archived' }).where(eq(schema.staffUsers.id, staff.id))
      resetting = resetPassword(one, token)
      // Long enough for the request to reach the row this transaction holds.
      await new Promise(resolve => setTimeout(resolve, 1500))
    })
    await resetting
    assert.equal((await staffRow(one.id, email))?.status, 'archived')
    assert.equal(await invitationStatus(staff.id), 'pending')
  })

  test('STF-63 when the address limit stops a link being mailed, the step says so rather than "link_sent"', async () => {
    // One address, as a studio's wifi is: the pool mails it so many links a minute.
    const wifi = { ...portalHeaders(one), 'Content-Type': 'application/json' }
    const refused: string[] = []
    for (let i = 0; i < 8; i++) {
      const email = at(`wifi-${i}`)
      await staffAt(one, email, await authUserId(email, false), 'active')
      const res = await harness.app.request('/api/v1/public/staff/sign-in-step', {
        method: 'POST',
        headers: wifi,
        body: JSON.stringify({ email }),
      })
      if (res.status === 200) {
        assert.equal(mailsTo(email).length, 1, `${email} was told a link is on its way`)
        continue
      }
      assert.equal(((await res.json()) as { error: string }).error, 'password_link_refused')
      assert.equal(mailsTo(email).length, 0)
      refused.push(email)
    }
    assert.ok(refused.length > 0 && refused.length < 8, `${refused.length} of 8 refused`)
  })

  test('STF-58 staff at another studio only are not registered here, and are mailed nothing', async () => {
    // Their password is that studio's, so here they are an unknown address like any other.
    const elsewhere = at('elsewhere')
    await staffAt(one, elsewhere, await authUserId(elsewhere, true), 'active')
    await assertNotRegistered(two, elsewhere)
    assert.equal(mailsTo(elsewhere).length, 0)
  })
})
