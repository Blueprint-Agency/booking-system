import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { CHECKOUT_RATE_LIMIT } from '../middleware/checkout-rate-limit'

/** What a member may ask about their saved cards in a minute (`routes/client/me.ts`). */
const CARD_CALLS_PER_MINUTE = 30

const run = Date.now().toString(36)

/**
 * Checkout's own budget, over real HTTP: tighter than the general
 * signed-in budget, and counted per member, not per address.
 */
describe('checkout rate limit', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')

  const FIRST = `first-${run}@checkout-limit.test`
  const SECOND = `second-${run}@checkout-limit.test`
  const EMAILS = [FIRST, SECOND]

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
  })

  after(async () => {
    if (!harness) return
    await harness.db.delete(schema.clients).where(inArray(schema.clients.email, EMAILS))
    await harness.db.delete(schema.emailLog).where(inArray(schema.emailLog.recipientEmail, EMAILS))
    await harness.db.delete(schema.clientAuthUsers).where(inArray(schema.clientAuthUsers.email, EMAILS))
    await harness.close()
  })

  const member = async (email: string) => {
    const { one } = harness.tenants
    const headers = await harness.signInAs('client', email, one)
    const [user] = await harness.db
      .select({ id: schema.clientAuthUsers.id })
      .from(schema.clientAuthUsers)
      .where(eq(schema.clientAuthUsers.email, email))
    await harness.db.insert(schema.clients).values({
      tenantId: one.id,
      email,
      name: 'Probe Member',
      phone: '+10000000000',
      authUserId: user!.id,
    })
    return headers
  }

  // The same address for both members: a studio's wifi, where the general
  // budget cannot tell them apart and this one must.
  const SHARED_ADDRESS = { 'X-Forwarded-For': '198.51.100.7' }

  /** Any checkout call will do; an empty promo check is the cheapest. */
  const checkoutCall = (headers: Record<string, string>) =>
    harness.app.request('/api/v1/me/checkout/validate-promo', {
      method: 'POST',
      headers: { ...headers, ...SHARED_ADDRESS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

  test('a member over the limit gets 429; another member and the rest of /me do not', async () => {
    const first = await member(FIRST)
    const second = await member(SECOND)

    for (let i = 0; i < CHECKOUT_RATE_LIMIT.limit; i++) {
      assert.notEqual((await checkoutCall(first)).status, 429, `request ${i + 1}`)
    }
    const refused = await checkoutCall(first)
    assert.equal(refused.status, 429)
    assert.deepEqual(await refused.json(), { error: 'rate_limited' })

    assert.notEqual((await checkoutCall(second)).status, 429, 'a second member has a budget of their own')

    const profile = await harness.app.request('/api/v1/me', { headers: { ...first, ...SHARED_ADDRESS } })
    assert.equal(profile.status, 200, 'non-checkout /me routes stay on the general budget')
  })

  test('PAY-114 resuming a purchase spends the checkout budget, and saved cards have a looser one of their own', async () => {
    const email = `fourth-${run}@checkout-limit.test`
    const fourth = await member(email)
    EMAILS.push(email)
    const someId = '00000000-0000-4000-8000-000000000000'
    const call = (method: string, path: string, body?: object) =>
      harness.app.request(`/api/v1/me${path}`, {
        method,
        headers: { ...fourth, ...SHARED_ADDRESS, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })

    for (let i = 0; i < CHECKOUT_RATE_LIMIT.limit; i++) {
      assert.equal((await call('POST', `/purchases/${someId}/resume`, {})).status, 404, `resume ${i + 1}`)
    }
    assert.equal((await call('POST', `/purchases/${someId}/resume`, {})).status, 429)
    assert.equal((await checkoutCall(fourth)).status, 429, 'one budget for both')

    for (let i = 0; i < CARD_CALLS_PER_MINUTE; i++) assert.equal((await call('GET', '/cards')).status, 200, `read ${i + 1}`)
    const refused = await call('GET', '/cards')
    assert.equal(refused.status, 429)
    assert.deepEqual(await refused.json(), { error: 'rate_limited' })
    assert.ok(Number(refused.headers.get('retry-after')) > 0)
    assert.equal((await call('DELETE', '/cards/pm_none')).status, 429, 'removing one spends the same budget')
    assert.equal((await call('GET', '/purchases/open')).status, 200, 'the rest of /me stays open')
  })

  // The budget is for calls that reach the payment provider. The review page
  // reads its options and the Add-On's quote on every visit, and neither opens
  // a session: counting them left a member who reloaded the Add-On page a few
  // times with "We couldn't price the add-on" and a $0 block.
  test('reads that open no payment session are neither refused nor counted', async () => {
    const third = await member(`third-${run}@checkout-limit.test`)
    EMAILS.push(`third-${run}@checkout-limit.test`)

    const reads = () => [
      harness.app.request('/api/v1/me/checkout/options', { headers: { ...third, ...SHARED_ADDRESS } }),
      harness.app.request('/api/v1/me/checkout/cross-location/quote', {
        method: 'POST',
        headers: { ...third, ...SHARED_ADDRESS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_package_id: '00000000-0000-4000-8000-000000000000' }),
      }),
    ]
    for (let i = 0; i < CHECKOUT_RATE_LIMIT.limit; i++) {
      for (const res of await Promise.all(reads())) assert.notEqual(res.status, 429, `read round ${i + 1}`)
    }
    assert.notEqual((await checkoutCall(third)).status, 429, 'the reads spent none of the checkout budget')

    for (let i = 1; i < CHECKOUT_RATE_LIMIT.limit; i++) await checkoutCall(third)
    assert.equal((await checkoutCall(third)).status, 429, 'the budget still holds for the rest')
    for (const res of await Promise.all(reads())) assert.notEqual(res.status, 429, 'reads stay open past it')
  })
})
