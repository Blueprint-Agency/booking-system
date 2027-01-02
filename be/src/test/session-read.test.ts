import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

/**
 * What a bearer token is worth on each request, over real HTTP: a session in
 * good standing is answered by one read of our own (`readPoolSession`), so what
 * makes one *not* in good standing is proved here rather than left to Better
 * Auth's suite.
 */
describe('reading a session', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let headers!: Record<string, string>
  let authUserId!: string

  const DAY = 24 * 60 * 60 * 1000
  const EMAIL = `session-read-${Date.now().toString(36)}@staff.test`

  const me = (as: Record<string, string>) => harness.app.request('/api/v1/portal/auth/me', { headers: as })
  const sessions = () =>
    harness.db.select().from(schema.staffAuthSessions).where(eq(schema.staffAuthSessions.userId, authUserId))
  const expireAt = (at: Date) =>
    harness.db.update(schema.staffAuthSessions).set({ expiresAt: at }).where(eq(schema.staffAuthSessions.userId, authUserId))

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    const { one } = harness.tenants
    await harness.signInAs('staff', EMAIL, one)
    const [user] = await harness.db.select().from(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, EMAIL))
    authUserId = user!.id
    await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId: one.id, email: EMAIL, name: 'Session Probe', role: 'admin', status: 'active', authUserId })
  })

  beforeEach(async () => {
    await harness.db.delete(schema.staffAuthSessions).where(eq(schema.staffAuthSessions.userId, authUserId))
    headers = await harness.signInAs('staff', EMAIL, harness.tenants.one)
  })

  after(async () => {
    if (!harness) return
    await harness.db.delete(schema.staffUsers).where(eq(schema.staffUsers.email, EMAIL))
    await harness.db.delete(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, EMAIL))
    await harness.close()
  })

  test('AUTH-22 a session in good standing is accepted, and reading it writes nothing', async () => {
    const [then] = await sessions()
    assert.equal((await me(headers)).status, 200)
    assert.deepEqual(await sessions(), [then])
  })

  test('AUTH-22 a token whose signature or text was changed is refused', async () => {
    const [token, signature] = decodeURIComponent(headers.Authorization!.slice('Bearer '.length)).split('.')
    const flipped = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1)
    for (const forged of [`${token}.${flipped(signature!)}`, `${flipped(token!)}.${signature}`, `${token}.`, `.${signature}`, '%E0%A4%A']) {
      const res = await me({ ...headers, Authorization: `Bearer ${forged}` })
      assert.equal(res.status, 401, `accepted ${forged}`)
    }
  })

  test('AUTH-22 a genuine signature written any other way than it was issued is refused, as Better Auth refuses it', async () => {
    const [token, signature] = decodeURIComponent(headers.Authorization!.slice('Bearer '.length)).split('.')
    assert.match(signature!, /=$/, 'issued in padded base64')
    const base64url = signature!.replaceAll('+', '-').replaceAll('/', '_')
    const rewritten = {
      'padding removed': signature!.replace(/=+$/, ''),
      'junk after the padding': `${signature}!!`,
      'junk inside': `${signature!.slice(0, 10)}*${signature!.slice(10)}`,
      'padding added': `${signature}=`,
      'base64url, unpadded': base64url.replace(/=+$/, ''),
    }
    for (const [how, other] of Object.entries(rewritten)) {
      const res = await me({ ...headers, Authorization: `Bearer ${encodeURIComponent(`${token}.${other}`)}` })
      assert.equal(res.status, 401, `accepted a signature with ${how}`)
    }
    assert.equal((await me(headers)).status, 200, 'the token as issued still works')
  })

  test('AUTH-22 an expired session is refused, and so is one signed out, on the very next request', async () => {
    assert.equal((await me(headers)).status, 200)
    await expireAt(new Date(Date.now() - 1_000))
    assert.equal((await me(headers)).status, 401)

    headers = await harness.signInAs('staff', EMAIL, harness.tenants.one)
    assert.equal((await me(headers)).status, 200)
    const out = await harness.app.request('/api/v1/auth/staff/sign-out', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert.equal(out.status, 200)
    assert.equal((await me(headers)).status, 401)
  })

  test('AUTH-22 a session used a day after it was last extended is extended again', async () => {
    const almostADayOn = new Date(Date.now() + 6 * DAY + 60_000)
    await expireAt(almostADayOn)
    assert.equal((await me(headers)).status, 200)
    assert.equal((await sessions())[0]!.expiresAt.getTime(), almostADayOn.getTime(), 'not due yet')

    await expireAt(new Date(Date.now() + 6 * DAY - 60_000))
    assert.equal((await me(headers)).status, 200)
    const left = (await sessions())[0]!.expiresAt.getTime() - Date.now()
    assert.ok(left > 7 * DAY - 60_000, 'it lasts the full seven days again')
  })

  test('AUTH-51 requests sent together on a session due its extension do not wait for the one that writes it', { timeout: 20_000 }, async () => {
    const { withTenant } = await import('../db')
    const { readPoolSession } = await import('../services/auth/better-auth')
    const { one } = harness.tenants
    await expireAt(new Date(Date.now() + 6 * DAY - 60_000))

    let extended!: () => void
    let finish!: () => void
    const written = new Promise<void>(resolve => (extended = resolve))
    const held = new Promise<void>(resolve => (finish = resolve))
    const token = headers.Authorization!.slice('Bearer '.length)
    // A slow request: it has extended the session and not finished.
    const slow = withTenant(one.id, async () => {
      const session = await readPoolSession('staff', token)
      extended()
      await held
      return session
    })
    await written
    try {
      assert.equal((await me(headers)).status, 200, 'answered while the other is still open')
    } finally {
      finish()
    }
    assert.equal((await slow)?.email, EMAIL)
    assert.ok((await sessions())[0]!.expiresAt.getTime() - Date.now() > 7 * DAY - 60_000, 'and it was extended')
  })

  test('AUTH-25 no pool takes a session token without its signature, or lists the sessions a person holds', async () => {
    const email = `signed-${Date.now().toString(36)}@session.test`
    const [client, staff, platform] = [
      await harness.signInAs('client', email, harness.tenants.one),
      await harness.signInAs('staff', email, harness.tenants.one),
      await harness.signInAs('platform', email, null),
    ]
    try {
      for (const [pool, as] of Object.entries({ client, staff, platform })) {
        const read = (Authorization: string) =>
          harness.app.request(`/api/v1/auth/${pool}/get-session`, { headers: { ...as, Authorization } })
        const issued = as.Authorization!
        const signed = (await (await read(issued)).json()) as { user?: { email: string } } | null
        assert.equal(signed?.user?.email, email, `${pool}: the token as issued works`)
        const unsigned = await read(decodeURIComponent(issued).split('.')[0]!)
        assert.equal(await unsigned.json(), null, `${pool} took an unsigned token`)

        const list = await harness.app.request(`/api/v1/auth/${pool}/list-sessions`, { headers: as })
        assert.equal(list.status, 404, `${pool}: ${await list.text()}`)
      }
    } finally {
      await harness.db.delete(schema.clientAuthUsers).where(eq(schema.clientAuthUsers.email, email))
      await harness.db.delete(schema.staffAuthUsers).where(eq(schema.staffAuthUsers.email, email))
      await harness.db.delete(schema.platformAuthUsers).where(eq(schema.platformAuthUsers.email, email))
    }
  })

  test('AUTH-22 a session of one studio is nobody at another', async () => {
    const { slug } = harness.tenants.two
    const res = await me({ ...headers, 'X-Tenant-Slug': slug, Origin: `http://${slug}.portal.localhost:3001` })
    assert.equal(res.status, 401)
  })
})
