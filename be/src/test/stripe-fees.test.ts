import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { sql } from 'drizzle-orm'
import Stripe from 'stripe'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { cardPaid, checkoutWebhook } from './checkout-webhook'
import type { StripeFake } from './stripe-fake'
import { withEnv } from './with-env'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY

/**
 * What Stripe charged for each payment, read by the `captureStripeFees` job.
 *
 * Each test has studios of its own, so the payments a run finds are the ones it
 * made. The job still visits every studio in the database: the others have no
 * account in the fake, so none of their payments reaches a call.
 */
describe('Stripe Fee capture', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  // To seal the credentials FIN-150 saves.
  withEnv({ PAYMENT_CREDENTIALS_KEY: randomBytes(32).toString('base64') })

  let harness!: TestApp
  let fake!: StripeFake
  let captureStripeFees!: typeof import('../services/billing/stripe-fees').captureStripeFees
  let runJob!: () => Promise<void>
  let credentials!: typeof import('../services/billing/provider-credentials')

  type Studio = { id: string; slug: string; accountId: string }
  const studios: string[] = []

  /** What Stripe says of each intent: its balance transaction, null for "not there yet", or an error. */
  const transactions = new Map<string, { fee: number; currency: string } | string | null | Error>()

  before(async () => {
    harness = await startTestApp()
    credentials = await import('../services/billing/provider-credentials')
    ;({ captureStripeFees } = await import('../services/billing/stripe-fees'))
    runJob = (await import('../jobs')).scheduledJobs.captureStripeFees
  })

  beforeEach(async () => {
    fake = (await import('./stripe-fake')).installStripeFake()
    transactions.clear()
    answerRetrieves()
  })

  afterEach(() => {
    fake.restore()
    harness.clock.reset()
  })

  after(async () => {
    if (!harness) return
    for (const id of studios) {
      await harness.db.execute(sql`DELETE FROM stripe_payments WHERE tenant_id = ${id}`)
      await harness.db.execute(sql`DELETE FROM purchases WHERE tenant_id = ${id}`)
      await harness.db.execute(sql`DELETE FROM tenants WHERE id = ${id}`)
    }
    await harness.close()
  })

  function answerRetrieves() {
    fake.reply('paymentIntents.retrieve', (id: unknown) => {
      const balance = transactions.get(String(id)) ?? null
      if (balance instanceof Error) throw balance
      return { id, latest_charge: { id: `ch_${String(id)}`, balance_transaction: balance } }
    })
  }

  async function studio({ connected = true } = {}): Promise<Studio> {
    const slug = `fees-${randomUUID().slice(0, 8)}`
    const [row] = await harness.db.execute<{ id: string }>(sql`
      INSERT INTO tenants (slug, name, timezone, status) VALUES (${slug}, ${slug}, 'Asia/Singapore', 'active') RETURNING id`)
    studios.push(row!.id)
    const accountId = `acct_${slug}`
    if (connected) fake.credentials(row!.id, { accountId })
    return { id: row!.id, slug, accountId }
  }

  /** A banked payment, `ago` old, on the studio's account unless `account` names another. */
  async function payment(
    at: Studio,
    over: { intent?: string; ago?: number; status?: string; provider?: string; account?: string | null } = {},
  ): Promise<string> {
    const intent = over.intent ?? `pi_${randomUUID().slice(0, 12)}`
    await harness.db.execute(sql`
      WITH sale AS (
        INSERT INTO purchases (tenant_id, kind, total_sgd, amount_paid_sgd, status, settled_at)
        VALUES (${at.id}, 'class_package', 100, 100, 'paid', now()) RETURNING id)
      INSERT INTO stripe_payments (tenant_id, payment_intent_id, purchase_id, amount_sgd, kind, status, provider, provider_account_id, created_at)
      SELECT ${at.id}, ${intent}, id, 100, 'class_package', ${over.status ?? 'succeeded'}::stripe_payment_status,
             ${over.provider ?? 'stripe'}::payment_provider, ${over.account === undefined ? at.accountId : over.account},
             ${new Date(Date.now() - (over.ago ?? 0)).toISOString()}::timestamptz
      FROM sale`)
    return intent
  }

  async function stored(at: { id: string }, intent: string): Promise<{ fee: string | null; nextTry: number | null }> {
    const [row] = await harness.db.execute<{ fee: string | null; next_try: number | null }>(sql`
      SELECT fee_sgd AS fee, (extract(epoch FROM fee_next_try_at) * 1000)::float8 AS next_try
      FROM stripe_payments WHERE tenant_id = ${at.id} AND payment_intent_id = ${intent}`)
    assert.ok(row)
    return { fee: row.fee, nextTry: row.next_try }
  }

  /** The intents asked for so far, in order. */
  const asked = () => fake.callsTo('paymentIntents.retrieve').map(call => String(call.args[0]))

  /** Stand the app's clock at a fixed instant, and return it. */
  function standAt(at: number): number {
    harness.clock.set(new Date(at))
    return at
  }

  test('FIN-131 a fee that is not there yet costs the payment nothing, and is recorded an hour later once it is', async () => {
    const schema = await import('../db/schema')
    const checkout = checkoutWebhook(harness, schema, fake)
    try {
      const intent = checkout.intent('fee')
      await checkout.deliver({
        clientId: await checkout.member(),
        packageId: await checkout.bundle('100.00'),
        intentId: intent,
        amountCents: 10_000,
        paid: cardPaid('visa', '4242'),
      })
      const banked = await checkout.payment(intent)
      assert.deepEqual([banked.status, banked.fee_sgd, banked.fee_next_try_at], ['succeeded', null, null])
      assert.ok(banked.client_package_id, 'what it bought was granted')
      assert.ok(
        fake.callsTo('paymentIntents.retrieve').every(c => !JSON.stringify(c.args).includes('balance_transaction')),
        'the webhook does not ask for the fee',
      )

      answerRetrieves()
      fake.calls.length = 0
      const at = { id: checkout.tenantId }
      const start = standAt(Date.now())
      await runJob()
      assert.deepEqual(await stored(at, intent), { fee: null, nextTry: start + HOUR })

      transactions.set(intent, { fee: 390, currency: 'sgd' })
      standAt(start + 45 * MINUTE)
      await runJob()
      assert.equal(asked().filter(id => id === intent).length, 1, 'not asked again within the hour')

      standAt(start + HOUR)
      await runJob()
      assert.deepEqual(await stored(at, intent), { fee: '3.90', nextTry: null })
      assert.deepEqual(fake.callsTo('paymentIntents.retrieve').at(-1)?.args[1], {
        expand: ['latest_charge.balance_transaction'],
      })
    } finally {
      await checkout.cleanup()
    }
  })

  test('FIN-131 a fee still missing after a day is asked for weekly, not hourly', async () => {
    const at = await studio()
    const intent = await payment(at, { ago: 2 * DAY })
    const start = standAt(Date.now())
    await captureStripeFees(at.id)
    assert.deepEqual(await stored(at, intent), { fee: null, nextTry: start + WEEK })
  })

  test('FIN-132 past payments are filled newest first, a batch a run, and only those Stripe took', async () => {
    const at = await studio()
    const oldest = await payment(at, { ago: 300 * DAY })
    const middle = await payment(at, { ago: 200 * DAY, status: 'refunded' })
    const newest = await payment(at, { ago: 100 * DAY })
    const others = [
      await payment(at, { provider: 'paynow', account: null }),
      await payment(at, { status: 'pending' }),
      await payment(at, { status: 'failed' }),
    ]
    for (const [i, intent] of [oldest, middle, newest, ...others].entries()) {
      transactions.set(intent, { fee: 101 + i, currency: 'sgd' })
    }

    assert.equal((await captureStripeFees(at.id, { batch: 2 })).recorded, 2)
    assert.deepEqual(asked(), [newest, middle])
    assert.equal((await captureStripeFees(at.id, { batch: 2 })).recorded, 1)
    assert.deepEqual(asked(), [newest, middle, oldest], 'the second run takes up where the first stopped')
    assert.equal((await captureStripeFees(at.id, { batch: 2 })).recorded, 0)
    assert.equal(asked().length, 3)

    assert.deepEqual(
      await Promise.all([oldest, middle, newest].map(async intent => (await stored(at, intent)).fee)),
      ['1.01', '1.02', '1.03'],
    )
    for (const intent of others) assert.deepEqual(await stored(at, intent), { fee: null, nextTry: null })
  })

  test('FIN-132 a run whose time is up asks nothing more and leaves the payment due', async () => {
    const at = await studio()
    const intent = await payment(at)
    await captureStripeFees(at.id, { until: Date.now() })
    assert.deepEqual(asked(), [])
    assert.deepEqual(await stored(at, intent), { fee: null, nextTry: null })
  })

  test('FIN-133 a recorded fee is never asked for again, S$0.00 included, and a refund leaves it', async () => {
    const at = await studio()
    const free = await payment(at)
    const refunded = await payment(at)
    transactions.set(free, { fee: 0, currency: 'sgd' })
    transactions.set(refunded, { fee: 390, currency: 'sgd' })
    await captureStripeFees(at.id)
    await harness.db.execute(
      sql`UPDATE stripe_payments SET status = 'refunded', refunded_at = now() WHERE tenant_id = ${at.id} AND payment_intent_id = ${refunded}`,
    )

    transactions.set(free, { fee: 999, currency: 'sgd' })
    transactions.set(refunded, { fee: 999, currency: 'sgd' })
    standAt(Date.now() + 30 * DAY)
    await captureStripeFees(at.id)

    assert.equal(asked().length, 2)
    assert.equal((await stored(at, free)).fee, '0.00')
    assert.equal((await stored(at, refunded)).fee, '3.90')
  })

  test("FIN-134 each studio's fee is read with its own key and written to its own payment", async () => {
    const one = await studio()
    const two = await studio()
    const intent = `pi_shared_${randomUUID().slice(0, 8)}`
    await payment(one, { intent })
    await payment(two, { intent })
    transactions.set(intent, { fee: 111, currency: 'sgd' })

    await captureStripeFees(one.id)
    assert.equal((await stored(one, intent)).fee, '1.11')
    assert.deepEqual(await stored(two, intent), { fee: null, nextTry: null })

    transactions.set(intent, { fee: 222, currency: 'sgd' })
    await runJob()
    assert.equal((await stored(one, intent)).fee, '1.11')
    assert.equal((await stored(two, intent)).fee, '2.22')
    assert.deepEqual(
      fake.callsTo('paymentIntents.retrieve').map(call => call.account),
      [one.accountId, two.accountId],
    )
  })

  test('FIN-135 a payment on an account the studio no longer supplies is not asked for, and waits a week', async () => {
    const at = await studio()
    const replaced = await payment(at, { account: 'acct_replaced' })
    const former = await payment(at, { account: null })
    const current = await payment(at)
    transactions.set(current, { fee: 390, currency: 'sgd' })
    const unconnected = await studio({ connected: false })
    const stranded = await payment(unconnected)

    const start = standAt(Date.now())
    await captureStripeFees(at.id)
    await captureStripeFees(unconnected.id)

    assert.deepEqual(asked(), [current])
    assert.equal((await stored(at, current)).fee, '3.90')
    for (const [where, intent] of [[at, replaced], [at, former], [unconnected, stranded]] as const) {
      assert.deepEqual(await stored(where, intent), { fee: null, nextTry: start + WEEK })
    }
  })

  const refusals: Array<[string, () => Error | string]> = [
    [
      'lacks the permission',
      () => new Stripe.errors.StripePermissionError({ type: 'invalid_request_error', message: 'insufficient permissions', statusCode: 403 }),
    ],
    [
      'is no longer valid',
      () => new Stripe.errors.StripeAuthenticationError({ type: 'invalid_request_error', message: 'Invalid API Key provided', statusCode: 401 }),
    ],
    ['gets the balance transaction back unexpanded', () => 'txn_unexpanded'],
  ]
  for (const [why, answer] of refusals) {
    test(`FIN-136 a key that ${why} costs one call, and the studio's payments wait a day`, async () => {
      const at = await studio()
      const intents = [await payment(at), await payment(at, { ago: DAY }), await payment(at, { ago: 2 * DAY })]
      for (const intent of intents) transactions.set(intent, answer())

      const start = standAt(Date.now())
      assert.equal((await captureStripeFees(at.id, { batch: 2 })).refused, true)
      await captureStripeFees(at.id, { batch: 2 })

      assert.equal(asked().length, 1)
      for (const intent of intents) assert.deepEqual(await stored(at, intent), { fee: null, nextTry: start + DAY })

      // Permission given: the payments are read when their turn comes.
      for (const intent of intents) transactions.set(intent, { fee: 390, currency: 'sgd' })
      standAt(start + DAY)
      assert.equal((await captureStripeFees(at.id)).recorded, 3)
    })
  }

  test('FIN-150 saving the studio’s Stripe credentials has its missing fees asked for at once, and no other studio’s', async () => {
    const at = await studio()
    const other = await studio()
    const [mine, done, theirs] = [await payment(at), await payment(at, { ago: DAY }), await payment(other)]
    transactions.set(done, { fee: 390, currency: 'sgd' })
    for (const intent of [mine, theirs]) {
      transactions.set(intent, new Stripe.errors.StripePermissionError({ type: 'invalid_request_error', message: 'insufficient permissions', statusCode: 403 }))
    }
    const start = standAt(Date.now())
    await harness.db.execute(sql`UPDATE stripe_payments SET fee_sgd = 3.9 WHERE payment_intent_id = ${done}`)
    for (const one of [at, other]) assert.equal((await captureStripeFees(one.id)).refused, true)
    assert.equal((await stored(at, mine)).nextTry, start + DAY)

    await credentials.saveProviderCredentials(at.id, { accountId: at.accountId, secretKey: 'sk_test_fees_new', webhookSecret: 'whsec_fees_new' })
    assert.deepEqual(await stored(at, mine), { fee: null, nextTry: null })
    assert.deepEqual(await stored(at, done), { fee: '3.90', nextTry: null })
    assert.equal((await stored(other, theirs)).nextTry, start + DAY)

    transactions.set(mine, { fee: 120, currency: 'sgd' })
    assert.equal((await captureStripeFees(at.id)).recorded, 1)
    assert.equal((await stored(at, mine)).fee, '1.20')
  })

  test('FIN-136 a payment Stripe does not know puts back only itself', async () => {
    const at = await studio()
    const known = await payment(at, { ago: DAY })
    const unknown = await payment(at)
    transactions.set(known, { fee: 390, currency: 'sgd' })
    transactions.set(
      unknown,
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such payment_intent',
        statusCode: 404,
      }),
    )
    const start = standAt(Date.now())
    await captureStripeFees(at.id)
    assert.deepEqual(await stored(at, unknown), { fee: null, nextTry: start + WEEK })
    assert.equal((await stored(at, known)).fee, '3.90')
  })

  test('FIN-137 a fee in another currency is not recorded', async () => {
    const at = await studio()
    const intent = await payment(at)
    transactions.set(intent, { fee: 390, currency: 'usd' })
    const start = standAt(Date.now())
    await captureStripeFees(at.id)
    assert.deepEqual(await stored(at, intent), { fee: null, nextTry: start + WEEK })
  })

  test("FIN-138 a studio that fails does not stop the others'", async () => {
    const unopenable = await studio()
    const down = await studio()
    const fine = await studio()
    const locked = await payment(unopenable)
    const unanswered = await payment(down)
    const notReached = await payment(down, { ago: DAY })
    const read = await payment(fine)
    transactions.set(unanswered, new Stripe.errors.StripeConnectionError({ type: 'api_error', message: 'connection reset' }))
    transactions.set(read, { fee: 390, currency: 'sgd' })
    credentials.setProviderCredentialsLoader(async tenantId => {
      if (tenantId === unopenable.id) throw new Error('sealed with another key')
      const at = [down, fine].find(each => each.id === tenantId)
      return at ? credentials.providerCredentials({ accountId: at.accountId, secretKey: 'sk_test_fee', webhookSecret: '' }) : null
    })

    const start = standAt(Date.now())
    harness.logs.clear()
    await runJob()

    assert.equal((await stored(fine, read)).fee, '3.90')
    assert.deepEqual(await stored(unopenable, locked), { fee: null, nextTry: null })
    assert.deepEqual(await stored(down, unanswered), { fee: null, nextTry: start + HOUR })
    assert.deepEqual(await stored(down, notReached), { fee: null, nextTry: null })
    assert.deepEqual(asked().sort(), [read, unanswered].sort())
    const failed = harness.logs.lines().filter(line => line.msg === 'cron job failed for tenant')
    assert.deepEqual(failed.map(line => [line.job, line.tenantId]), [['captureStripeFees', unopenable.id]])
  })
})
