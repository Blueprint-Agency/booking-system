import test from 'node:test'
import assert from 'node:assert/strict'
import Stripe from 'stripe'

import {
  buyerFor,
  checkoutSessionParams,
  itemName,
  partPaymentLine,
  purchaseKindFor,
  requestCheckoutSession,
  totalCents,
  type CheckoutSessionInput,
} from './checkout-session'
import { STRIPE_API_VERSION } from '../../lib/stripe'
import { AppError } from '../../shared/errors'
import { toSgd } from '../../shared/money'

test('the Purchase kind is read off the same field the webhook dispatches on', () => {
  assert.equal(purchaseKindFor({ kind: 'class_package' }), 'class_package')
  assert.equal(purchaseKindFor({ kind: 'pt_package' }), 'pt_package')
  assert.equal(purchaseKindFor({ kind: 'workshop' }), 'workshop')
  assert.equal(purchaseKindFor({ kind: 'merch' }), 'merch')
  assert.equal(purchaseKindFor({ kind: 'cross_location_add_on' }), 'cross_location_add_on')
  assert.equal(purchaseKindFor({ kind: 'corporate_package' }), 'corporate_package')
})

test('a kind nothing could grant is refused rather than becoming a meaningless Purchase', () => {
  assert.throws(() => purchaseKindFor({}), (err: unknown) => {
    assert.ok(err instanceof AppError)
    assert.equal(err.code, 'checkout_kind_unknown')
    return true
  })
  assert.throws(() => purchaseKindFor({ kind: 'gift_card' }), AppError)
})

test('the total is what the lines add up to — the plan and its Add-On together', () => {
  assert.equal(totalCents([]), 0)
  assert.equal(
    totalCents([
      { name: 'Unlimited 3 months', description: '', amountCents: 500_00 },
      { name: 'Cross-Location Add-On', description: '', amountCents: 90_00 },
    ]),
    590_00,
  )
})

test('a sale with no buyer is refused, not left to fail as a foreign key', () => {
  assert.equal(buyerFor({ client_id: 'c-1' }), 'c-1')
  assert.throws(() => buyerFor({ kind: 'merch' }), (err: unknown) => {
    assert.ok(err instanceof AppError)
    assert.equal(err.code, 'checkout_client_missing')
    return true
  })
})

test('a total in cents becomes the numeric string the ledger stores', () => {
  assert.equal(toSgd(0), '0.00')
  assert.equal(toSgd(590_00), '590.00')
  assert.equal(toSgd(12_950), '129.50')
})

// --- Part Payment -----------------------------------------------------

const LINES = [
  { name: 'Unlimited · 6 months', description: 'Acme Yoga', amountCents: 600_00 },
  { name: 'Cross-Location Add-On', description: 'Acme Yoga', amountCents: 180_00 },
]

const sessionInput = (over: Partial<CheckoutSessionInput> = {}): CheckoutSessionInput => ({
  tenantId: 't1',
  email: 'member@example.com',
  lines: LINES,
  expiresAt: null,
  metadata: { kind: 'class_package', client_id: 'c-1' },
  successUrl: 'https://studio.example/ok',
  cancelUrl: 'https://studio.example/no',
  ...over,
})

test('an ordinary sale charges every line as it stands', () => {
  const params = checkoutSessionParams(sessionInput())
  assert.equal(params.line_items?.length, 2)
  assert.deepEqual(
    params.line_items!.map(l => l.price_data!.unit_amount),
    [600_00, 180_00],
  )
})

test('PAY-86 Stripe is asked for cards only on every sale, so PayNow is never offered there', () => {
  const kinds = ['class_package', 'pt_package', 'workshop', 'merch', 'cross_location_add_on', 'corporate_package']
  for (const kind of kinds) {
    const metadata = { kind, client_id: 'c-1' }
    for (const over of [{}, { customerId: 'cus_1' }, { customerId: 'cus_1', saveCard: true }, { partPaymentCents: 300_00 }]) {
      const params = checkoutSessionParams(sessionInput({ metadata, ...over }))
      assert.deepEqual(params.payment_method_types, ['card'], `${kind} ${JSON.stringify(over)}`)
    }
  }
})

test('PAY-132 Link is hidden on every sale, and the card is asked for nothing more', () => {
  const kinds = ['class_package', 'pt_package', 'workshop', 'merch', 'cross_location_add_on', 'corporate_package']
  for (const kind of kinds) {
    const metadata = { kind, client_id: 'c-1' }
    for (const over of [{}, { customerId: 'cus_1' }, { customerId: 'cus_1', saveCard: true }, { partPaymentCents: 300_00 }]) {
      const params = checkoutSessionParams(sessionInput({ metadata, ...over }))
      const sale = `${kind} ${JSON.stringify(over)}`
      assert.deepEqual(params.wallet_options, { link: { display: 'never' } }, sale)
      // 3-D Secure is the bank's to ask for: this platform neither forces nor waives it.
      assert.equal(params.payment_method_options, undefined, sale)
    }
  }
})

test('PAY-132 the session request alone is sent in the API version that documents hiding Link', async () => {
  const sent: Array<{ version: string | null; body: string }> = []
  // The real SDK over a network that only records: what matters is the header
  // that leaves, not the option this code hands over.
  const stripe = new Stripe('sk_test_not_a_key', {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient(async (_url: unknown, init?: RequestInit) => {
      sent.push({
        version: new Headers(init?.headers).get('stripe-version'),
        body: decodeURIComponent(String(init?.body ?? '')),
      })
      return Response.json({ id: 'cs_1', object: 'checkout.session', url: 'https://pay.example.test/cs_1' })
    }),
  })

  const session = await requestCheckoutSession(stripe, sessionInput())
  await stripe.checkout.sessions.retrieve(session.id)

  assert.equal(session.url, 'https://pay.example.test/cs_1')
  assert.deepEqual(sent.map(r => r.version), ['2025-04-30.basil', '2023-10-16'])
  assert.match(sent[0]!.body, /wallet_options\[link\]\[display\]=never/)
  // That version would otherwise capture asynchronously, which no sale here has done.
  assert.match(sent[0]!.body, /payment_intent_data\[capture_method\]=automatic(&|$)/)
})

test('a part payment is ONE line for the instalment', () => {
  const params = checkoutSessionParams(
    sessionInput({ partPaymentCents: 300_00 }))
  assert.equal(params.line_items?.length, 1)
  assert.equal(params.line_items![0]!.price_data!.unit_amount, 300_00)
})

test('CORP-02 a corporate sale keeps every line intact, and keeps no card unasked', () => {
  const params = checkoutSessionParams(
    sessionInput({ metadata: { kind: 'corporate_package', client_id: 'c-1' } }))
  assert.deepEqual(params.payment_method_types, ['card'])
  assert.equal(params.line_items?.length, 2)
  assert.equal(params.payment_intent_data?.setup_future_usage, undefined, 'consent to keep the card is still the member’s')
})

test('the part-payment line names the remainder, and what it does not buy', () => {
  const partial = partPaymentLine(LINES, 300_00, 480_00)
  assert.match(partial.name, /Part payment towards/)
  assert.match(partial.description, /S\$480\.00/)
  assert.match(partial.description, /no place is held/)

  const settling = partPaymentLine(LINES, 480_00, 0)
  assert.match(settling.description, /settles the balance in full/)
  assert.doesNotMatch(settling.description, /still be owed/)
})

test('an unfinished sale can be named from its Purchase alone', () => {
  assert.equal(itemName(LINES), 'Unlimited · 6 months + 1 more')
  assert.equal(itemName([LINES[0]!]), 'Unlimited · 6 months')
  assert.equal(itemName([]), 'Purchase')
})

// --- Saved cards -----------------------------------------------------

test('without a Customer the session is an email, exactly as it always was', () => {
  const params = checkoutSessionParams(sessionInput())
  assert.equal(params.customer_email, 'member@example.com')
  assert.equal(params.customer, undefined)
  assert.equal(params.payment_intent_data?.setup_future_usage, undefined)
})

test('a Customer replaces the email — Stripe refuses a session carrying both', () => {
  const params = checkoutSessionParams(sessionInput({ customerId: 'cus_1' }))
  assert.equal(params.customer, 'cus_1')
  assert.equal(params.customer_email, undefined)
})

test('a card is kept only where the member asked for it to be kept', () => {
  const asked = checkoutSessionParams(
    sessionInput({ customerId: 'cus_1', saveCard: true }))
  // `on_session`: this card is only ever charged with the member watching, so
  // the bank can authenticate then rather than up front.
  assert.equal(asked.payment_intent_data?.setup_future_usage, 'on_session')

  const declined = checkoutSessionParams(
    sessionInput({ customerId: 'cus_1', saveCard: false }))
  assert.equal(declined.payment_intent_data?.setup_future_usage, undefined)
})

test('consent without a Customer keeps nothing — there is nothing to attach to', () => {
  const params = checkoutSessionParams(sessionInput({ saveCard: true }))
  assert.equal(params.payment_intent_data?.setup_future_usage, undefined)
  assert.equal(params.customer_email, 'member@example.com')
})

test('a part payment still carries the Customer — that is the whole point of it', () => {
  const params = checkoutSessionParams(
    sessionInput({ customerId: 'cus_1', partPaymentCents: 300_00 }))
  assert.equal(params.customer, 'cus_1')
  assert.deepEqual(params.payment_method_types, ['card'])
})

test('the metadata a saved card rides in on is still the tenant-stamped one', () => {
  const params = checkoutSessionParams(
    sessionInput({ customerId: 'cus_1', saveCard: true }))
  assert.equal(params.payment_intent_data?.metadata?.tenant_id, 't1')
  assert.equal(params.payment_intent_data?.metadata?.client_id, 'c-1')
})
