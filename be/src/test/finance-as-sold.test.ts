import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import { ownAccountId, stripeWebhookPath, type StripeFake } from './stripe-fake'

/**
 * What a month earned is what was sold in it: nothing staff do to a member's
 * plan afterwards, and no late word from Stripe, rewrites it.
 *
 * Over HTTP, as staff press it and as Stripe delivers it, and read off the
 * Finance endpoints, with Stripe itself the in-process fake.
 */
describe('Finance keeps what was sold', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const DAY = 86_400_000
  const MINUTE = 60_000

  /** Each scenario has a stretch of the 2010s to itself, where no other file's rows are. */
  const BASE = Date.UTC(2010, 0, 1) + Math.floor(Math.random() * 300) * DAY
  let stretch = 0
  const scenario = () => {
    const start = BASE + stretch++ * 90 * DAY
    const on = (day: number) => new Date(start + day * DAY + 10 * 3_600_000)
    const month = (n: number) => ({
      from: new Date(start + n * 30 * DAY).toISOString(),
      to: new Date(start + (n + 1) * 30 * DAY - 1).toISOString(),
    })
    return { on, first: month(0), second: month(1), third: month(2), endOfFirst: new Date(start + 30 * DAY - 10 * MINUTE) }
  }

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let stripe!: StripeFake
  let one!: Tenant
  let admin!: Staff
  let here!: string
  let there!: string
  let entityId!: string
  let bundleId!: string
  const BUNDLE = `Sold bundle ${run}`

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>
  type Line = {
    kind: string
    type: string
    id: string
    occurred_at: string
    variant: string | null
    refund_of: string | null
    location_id: string | null
    entity_id: string | null
    paid_sgd: number | null
    list_price_sgd: number | null
    refunded: boolean
    complimentary: boolean
    method_label: string | null
  }
  type Ledger = { rows: Line[]; totals: { gross_sgd: number; refunds_sgd: number; net_sgd: number } }

  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))

  async function call(method: string, path: string, body?: unknown, status = 200): Promise<any> {
    const res = await harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...admin.headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    assert.equal(res.status, status, `${method} ${path}: ${text}`)
    return text ? JSON.parse(text) : {}
  }
  const ledger = (query: Record<string, string>): Promise<Ledger> => call('GET', `/portal/admin/finance?${new URLSearchParams(query)}`)
  const overview = (query: Record<string, string>) => call('GET', `/portal/admin/finance/overview?${new URLSearchParams(query)}`)
  /** Gross, Refunds and Net of a month, which the list and the overview must agree on. */
  const figures = async (query: Record<string, string>) => {
    const { totals } = await ledger(query)
    assert.deepEqual((await overview(query)).totals, totals)
    return [totals.gross_sgd, totals.refunds_sgd, totals.net_sgd]
  }

  /** What staff do on the member's page, on a day. */
  const onDay = async <T>(day: Date, act: () => Promise<T>): Promise<T> => {
    harness.clock.set(day)
    try {
      return await act()
    } finally {
      harness.clock.reset()
    }
  }
  const setAddOn = (who: Member, planId: string, paid: number | null, method?: string) =>
    call('POST', `/portal/admin/clients/${who.clientId}/packages/${planId}/cross-location`, { paid_sgd: paid, method, processed_by: 'customer', reason: 'Counter' })
  const moveHome = (who: Member, planId: string, locationId: string) =>
    call('POST', `/portal/admin/clients/${who.clientId}/packages/${planId}/location`, { location_id: locationId, reason: 'Wrong studio' })

  /** An event as Stripe sends it: `created` is when it happened, whenever it reaches us. */
  const deliver = async (type: string, object: Record<string, unknown>, created: Date) => {
    const res = await harness.app.request(stripeWebhookPath(one.slug), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=fake' },
      body: JSON.stringify({ id: `evt_${randomUUID()}`, type, created: Math.floor(created.getTime() / 1000), data: { object } }),
    })
    assert.equal(res.status, 200, await res.text())
  }
  const refunded = (intent: string, at: Date, returned: number, cents = returned) =>
    deliver('charge.refunded', { payment_intent: intent, amount_captured: cents, amount_refunded: returned, metadata: {} }, at)
  const refundUpdate = (intent: string, at: Date, refund: { id: string; status: string; amount: number }, type = 'charge.refund.updated') =>
    deliver(type, { ...refund, payment_intent: intent }, at)
  const dispute = (intent: string, at: Date, id: string, status: string, amount: number) =>
    deliver('charge.dispute.closed', { id, payment_intent: intent, status, amount, created: Math.floor(at.getTime() / 1000) }, at)
  /** A checkout paid on Stripe's hosted page. */
  const paidCheckout = (metadata: Record<string, string>, cents: number, at: Date, intent = `pi_${randomUUID()}`) =>
    deliver(
      'checkout.session.completed',
      { id: `cs_${randomUUID()}`, payment_status: 'paid', payment_intent: intent, amount_total: cents, metadata },
      at,
    ).then(() => intent)

  /* ── what was sold ──────────────────────────────────────────────────── */

  type Over = Record<string, unknown>
  const sale = async (who: Member, kind: string, total: string, at: Date, over: Over = {}) =>
    (
      await fixtures.insertRow('purchases', one.id, {
        client_id: who.clientId,
        kind,
        total_sgd: total,
        amount_paid_sgd: total,
        status: 'paid',
        settled_at: at.toISOString(),
        created_at: at.toISOString(),
        ...over,
      })
    ).id as string
  const payment = async (who: Member, purchaseId: string, kind: string, amount: string, at: Date, over: Over = {}) => {
    const intent = `pi_${randomUUID()}`
    await fixtures.insertRow('stripe_payments', one.id, {
      payment_intent_id: intent,
      purchase_id: purchaseId,
      amount_sgd: amount,
      kind,
      client_id: who.clientId,
      status: 'succeeded',
      provider: 'stripe',
      provider_account_id: ownAccountId(one),
      method: 'card',
      created_at: at.toISOString(),
      ...over,
    })
    return intent
  }
  /** An Unlimited Plan at S$300 with the Add-On at S$60 in the same charge, or without it. */
  const plan = async (who: Member, at: Date, { addOn, gift = false }: { addOn?: string; gift?: boolean } = {}) => {
    const price = gift ? 0 : 300
    const total = (price + Number(addOn ?? 0)).toFixed(2)
    const purchaseId = await sale(who, 'class_package', total, at, {
      metadata: JSON.stringify({ item_name: 'Unlimited', cross_location_sgd: addOn ?? '' }),
    })
    const intent = gift ? null : await payment(who, purchaseId, 'class_package', total, at)
    const { id } = await fixtures.insertRow('client_packages', one.id, {
      client_id: who.clientId,
      kind: 'unlimited',
      location_id: here,
      duration_months: 3,
      validity_days: null,
      cross_location_paid_sgd: addOn ?? null,
      purchase_id: purchaseId,
      purchased_at: at.toISOString(),
      active: true,
      complimentary: gift,
      amount_paid_sgd: price.toFixed(2),
      list_price_sgd: '300.00',
    })
    return { id: id as string, intent: intent!, purchaseId }
  }
  const bundle = async (who: Member, at: Date, cents = 10_000) => {
    const purchaseId = await sale(who, 'class_package', (cents / 100).toFixed(2), at)
    const intent = await payment(who, purchaseId, 'class_package', (cents / 100).toFixed(2), at)
    const { id } = await fixtures.insertRow('client_packages', one.id, {
      client_id: who.clientId,
      kind: 'credit_bundle',
      source_class_package_id: bundleId,
      validity_days: 90,
      credits_or_sessions_remaining: 10,
      purchase_id: purchaseId,
      purchased_at: at.toISOString(),
      active: true,
      amount_paid_sgd: (cents / 100).toFixed(2),
      list_price_sgd: (cents / 100).toFixed(2),
    })
    return { id: id as string, intent, purchaseId }
  }
  const pkg = async (id: string) =>
    (await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id)))[0]!
  const paymentRow = async (intent: string) =>
    (await harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.paymentIntentId, intent)))[0]!
  const addOns = (l: Ledger) =>
    l.rows
      .filter(r => r.type === 'addon')
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
      .map(r => [r.occurred_at, r.paid_sgd, r.method_label, r.refunded, r.complimentary])

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    fixtures = memberFixtures(harness, schema, `as-sold-${run}.test`)
    one = harness.tenants.one
    stripe = (await import('./stripe-fake')).installStripeFake()
    stripe.ownAccount(one)
    stripe.reply('refunds.create', {})
    stripe.reply('webhooks.constructEvent', (body: unknown) => JSON.parse(String(body)))
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    here = (await fixtures.insertRow('locations', one.id, { name: `Here ${run}` })).id as string
    there = (await fixtures.insertRow('locations', one.id, { name: `There ${run}` })).id as string
    const [entity] = await harness.db.select().from(schema.entities).where(eq(schema.entities.tenantId, one.id)).limit(1)
    entityId = entity!.id
    bundleId = (await fixtures.insertRow('class_packages', one.id, { name: BUNDLE, price_sgd: '100.00', entity_id: entityId })).id as string
  })

  after(async () => {
    stripe?.restore()
    if (!harness) return
    await fixtures.cleanup()
    await harness.close()
  })

  /* ── what staff do later ────────────────────────────────────────────── */

  test('FIN-99 an Add-On bought with its plan stays sold when staff remove it, and the plan’s Refund then returns exactly what was sold', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await plan(who, on(3), { addOn: '60.00' })
    assert.deepEqual(await figures(first), [360, 0, 360])

    await onDay(on(33), () => setAddOn(who, held.id, null))
    assert.equal((await pkg(held.id)).crossLocationPaidSgd, null, 'the plan covers its Home Location alone')
    assert.deepEqual(await figures(first), [360, 0, 360], 'the month it was sold in is as it closed')
    assert.deepEqual(await figures(second), [0, 0, 0])

    await refunded(held.intent, on(63), 36_000)
    assert.deepEqual(await figures(third), [0, 360, -360])
    assert.deepEqual(addOns(await ledger(first)), [[on(3).toISOString(), 60, 'Card', true, false]], 'its money went back with the plan')
    assert.equal((await figures({ from: first.from, to: third.to }))[2], 0)
  })

  test('FIN-100 an Add-On staff attach later is its own sale, on that day, paid the way they said, counted on a gifted plan too, and not refunded with the plan', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await plan(who, on(3))
    await onDay(on(35), () => setAddOn(who, held.id, 60, 'cash'))
    assert.deepEqual(await figures(first), [300, 0, 300], 'the plan’s month does not move')
    assert.deepEqual(await figures(second), [60, 0, 60])
    assert.deepEqual(addOns(await ledger(second)), [[on(35).toISOString(), 60, 'Cash', false, false]])
    assert.deepEqual((await ledger({ ...second, method: 'cash' })).rows.map(r => r.type), ['addon'])

    await refunded(held.intent, on(63), 30_000)
    assert.deepEqual(addOns(await ledger(second)), [[on(35).toISOString(), 60, 'Cash', false, false]], 'none of its money went back')
    assert.deepEqual(await figures(third), [0, 300, -300])

    const gifted = scenario()
    const friend = await member()
    const free = await plan(friend, gifted.on(3), { gift: true })
    await onDay(gifted.on(35), () => setAddOn(friend, free.id, 60, 'paynow'))
    assert.deepEqual(await figures(gifted.first), [0, 0, 0])
    assert.deepEqual(await figures(gifted.second), [60, 0, 60], 'money was collected for it')
    assert.deepEqual(addOns(await ledger(gifted.second)), [[gifted.on(35).toISOString(), 60, 'PayNow', false, false]])
  })

  test('FIN-100 an Add-On attached by a portal that does not ask how it was paid records no method, never the plan’s', async () => {
    const { on, second } = scenario()
    const who = await member()
    const held = await plan(who, on(3))
    await onDay(on(35), () => setAddOn(who, held.id, 25))
    assert.deepEqual(addOns(await ledger(second)), [[on(35).toISOString(), 25, null, false, false]])
    // Saved twice is the one sale.
    await onDay(on(36), () => setAddOn(who, held.id, 25))
    assert.deepEqual(await figures(second), [25, 0, 25])
  })

  test('FIN-101 an Add-On staff attach after removing one the member paid for is a second sale, a correction to either changes that one alone, and refunding the one on the plan takes it off', async () => {
    const who = await member()
    const soldAt = new Date(Date.now() - 20 * DAY)
    const held = await plan(who, new Date(Date.now() - 30 * DAY))
    const card = await sale(who, 'cross_location_add_on', '100.00', soldAt)
    await payment(who, card, 'class_package', '100.00', soldAt, { client_package_id: held.id })
    await harness.db.update(schema.clientPackages).set({ crossLocationPaidSgd: '100.00' }).where(eq(schema.clientPackages.id, held.id))

    const mine = async () => {
      const paid = await harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientPackageId, held.id))
      const ids = new Set([held.id, ...paid.map(p => p.purchaseId)])
      const l = await ledger({ from: new Date(Date.now() - 60 * DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() })
      return addOns({ ...l, rows: l.rows.filter(r => ids.has(r.id)) }).map(r => [r[1], r[2], r[3]])
    }
    await setAddOn(who, held.id, null)
    await setAddOn(who, held.id, 40, 'cash')
    assert.deepEqual(await mine(), [[100, 'Card', false], [40, 'Cash', false]])
    await setAddOn(who, held.id, 45)
    assert.deepEqual(await mine(), [[100, 'Card', false], [45, 'Cash', false]])
    await setAddOn(who, held.id, null)
    assert.deepEqual(await mine(), [[100, 'Card', false], [45, 'Cash', false]], 'removing it keeps the corrected amount')

    await setAddOn(who, held.id, 30, 'card')
    const { payments } = await call('GET', `/portal/admin/clients/${who.clientId}`)
    const last = payments.find((p: any) => p.amount_sgd === '30.00')
    assert.equal(last.sale_refund.by_hand, true, 'the studio took it, so the studio gives it back')
    await call('POST', `/portal/admin/clients/${who.clientId}/purchases/${last.sale_refund.purchase_id}/refund`, { reason: 'Changed mind' })
    assert.equal((await pkg(held.id)).crossLocationPaidSgd, null)
    assert.deepEqual(await mine(), [[100, 'Card', false], [45, 'Cash', false], [30, 'Card', true]])
  })

  test('FIN-102 moving a member’s Home Location leaves the plan, its Add-On and their Refunds at the Location they were sold at', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await plan(who, on(3), { addOn: '60.00' })
    await onDay(on(32), () => moveHome(who, held.id, there))
    assert.equal((await ledger({ ...first, location: here })).totals.gross_sgd, 360)
    assert.deepEqual((await ledger({ ...first, location: there })).rows, [])

    // Off the plan, and sold again where the member is now; then they move back.
    await onDay(on(34), () => setAddOn(who, held.id, null))
    await onDay(on(35), () => setAddOn(who, held.id, 20, 'card'))
    await onDay(on(36), () => moveHome(who, held.id, here))
    assert.deepEqual((await ledger({ ...second, location: there })).rows.map(r => r.paid_sgd), [20])
    assert.deepEqual((await ledger({ ...second, location: here })).rows, [])

    await onDay(on(62), () => moveHome(who, held.id, there))
    await refunded(held.intent, on(63), 36_000)
    assert.deepEqual((await ledger({ ...third, location: here })).totals.refunds_sgd, 360)
    assert.deepEqual((await ledger({ ...third, location: there })).rows, [])
  })

  test('FIN-112 an Add-On whose amount staff corrected nets to zero with its Refund: once refunded, the sale reads what was charged, which is what went back', async () => {
    const whole = (from: { from: string }, to: { to: string }) => figures({ from: from.from, to: to.to })
    for (const corrected of [0, 50]) {
      const { on, first, second, third } = scenario()
      const who = await member()
      const held = await plan(who, on(3), { addOn: '60.00' })
      await onDay(on(33), () => setAddOn(who, held.id, corrected))
      assert.deepEqual(await figures(first), [300 + corrected, 0, 300 + corrected], 'the correction stands while the sale does')
      await refunded(held.intent, on(63), 36_000)
      assert.deepEqual(await figures(third), [0, 360, -360], 'what Stripe returned')
      assert.deepEqual(addOns(await ledger(first)), [[on(3).toISOString(), 60, 'Card', true, false]])
      assert.deepEqual(await whole(first, third), [360, 360, 0])
      assert.deepEqual(await figures(second), [0, 0, 0])
    }

    // Corrected, and taken off the plan before the Refund.
    const off = scenario()
    const other = await member()
    const taken = await plan(other, off.on(3), { addOn: '60.00' })
    await onDay(off.on(33), () => setAddOn(other, taken.id, 50))
    await onDay(off.on(34), () => setAddOn(other, taken.id, null))
    assert.deepEqual(await figures(off.first), [350, 0, 350])
    await refunded(taken.intent, off.on(63), 36_000)
    assert.deepEqual(await whole(off.first, off.third), [360, 360, 0])

    // One staff recorded, corrected and gave back by hand.
    const window = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() }
    const third = await member()
    const plain = await plan(third, scenario().on(3))
    const before = await figures(window)
    await setAddOn(third, plain.id, 40, 'cash')
    await setAddOn(third, plain.id, 45)
    assert.equal((await figures(window))[2]! - before[2]!, 45)
    const { payments } = await call('GET', `/portal/admin/clients/${third.clientId}`)
    const sold = payments.find((p: any) => p.amount_sgd === '40.00')
    await call('POST', `/portal/admin/clients/${third.clientId}/purchases/${sold.sale_refund.purchase_id}/refund`, { reason: 'Changed mind' })
    assert.equal((await figures(window))[2], before[2])
  })

  /* ── what Stripe says late ──────────────────────────────────────────── */

  test('FIN-103 a sale and its Refund delivered days late sit in the month they happened, and a Refund is never dated before its sale settled', async () => {
    const { on, first, second, third, endOfFirst } = scenario()
    const who = await member()
    const intent = await paidCheckout(
      { kind: 'class_package', package_id: bundleId, client_id: who.clientId, amount_sgd: '100.00' },
      10_000,
      endOfFirst,
    )
    assert.deepEqual(await figures(first), [100, 0, 100], 'ten minutes to midnight, delivered long after')
    const merch = await fixtures.insertRow('merch', one.id, { title: `Mat ${run}`, price_sgd: '25.00' })
    await paidCheckout(
      { kind: 'merch', merch_id: merch.id as string, client_id: who.clientId, amount_sgd: '25.00', merch_title: `Mat ${run}` },
      2_500,
      endOfFirst,
    )
    assert.deepEqual(await figures(first), [125, 0, 125])

    await refunded(intent, new Date(endOfFirst.getTime() + 30 * DAY), 10_000)
    assert.deepEqual(await figures(second), [0, 100, -100])
    assert.deepEqual(await figures(third), [0, 0, 0])

    // Settled, as this app recorded it before, a while after the money was taken.
    const later = await bundle(who, on(62))
    await refunded(later.intent, on(61), 10_000)
    assert.deepEqual(await figures(third), [100, 100, 0], 'still a Refund of it')

    // The last part of a payment ends it on its own day too.
    const parts = scenario()
    const other = await bundle(who, parts.on(3))
    await refunded(other.intent, parts.on(33), 4_000, 10_000)
    await dispute(other.intent, parts.on(34), `dp_${randomUUID()}`, 'lost', 2_000)
    await refunded(other.intent, parts.on(63), 8_000, 10_000)
    assert.deepEqual([await figures(parts.second), await figures(parts.third)], [[0, 60, -60], [0, 40, -40]])

    // A part and the rest in one second, which is as finely as Stripe dates them, still read in order.
    const same = scenario()
    const quick = await bundle(who, same.on(3))
    await refunded(quick.intent, same.on(33), 4_000, 10_000)
    await refunded(quick.intent, same.on(33), 10_000)
    assert.deepEqual((await ledger(same.second)).rows.map(r => [r.paid_sgd, r.variant]), [[-60, null], [-40, 'Part refund']])
    const [rest, part] = (await ledger(same.second)).rows
    assert.ok(rest!.occurred_at > part!.occurred_at)
  })

  test('FIN-104 a corporate payment refunded before it was recorded is no sale and no Refund', async () => {
    const { on, first } = scenario()
    const who = await member()
    const corporate = await fixtures.insertRow('corporate_packages', one.id, { name: `Early ${run}`, price_sgd: '500.00', created_by_staff_id: admin.row.id })
    stripe.reply('paymentIntents.retrieve', { latest_charge: { amount_captured: 50_000, amount_refunded: 50_000 } })
    let intent: string
    try {
      intent = await paidCheckout(
        { kind: 'corporate_package', package_id: corporate.id as string, client_id: who.clientId, amount_sgd: '500.00' },
        50_000,
        on(5),
      )
    } finally {
      stripe.reply('paymentIntents.retrieve', { latest_charge: null })
    }
    const row = await paymentRow(intent)
    assert.equal(row.status, 'refunded')
    assert.deepEqual(await figures(first), [0, 0, 0])
    const ever = await ledger({ from: first.from, to: new Date(Date.now() + DAY).toISOString() })
    const its = ever.rows.filter(r => r.id === row.id) as unknown as { kind: string; paid_sgd: number | null; stripe_fees_missing: number }[]
    assert.deepEqual(its.map(r => [r.kind, r.paid_sgd, r.stripe_fees_missing]), [['fee', null, 1]], 'on no day, save for what Stripe charged, not recorded yet')
  })

  const bell = async (paymentId: string) =>
    ((await call('GET', '/portal/attention?limit_per_group=50')).needs_action.groups as any[])
      .flatMap(g => g.items)
      .filter(i => i.id === `refund_returned_to_studio:${paymentId}`)

  test('FIN-93 a dispute lost in full and later won counts again from the day the money came back; the package stays ended and an Admin is told', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await bundle(who, on(3))
    const id = `dp_${randomUUID()}`
    await dispute(held.intent, on(33), id, 'lost', 10_000)
    assert.deepEqual(await figures(second), [0, 100, -100])

    await dispute(held.intent, on(63), id, 'won', 10_000)
    await dispute(held.intent, on(63), id, 'won', 10_000)
    await dispute(held.intent, on(33), id, 'lost', 10_000)
    assert.deepEqual([await figures(first), await figures(second), await figures(third)], [[100, 0, 100], [0, 100, -100], [0, -100, 100]])
    const [back] = (await ledger(third)).rows
    assert.deepEqual([back!.type, back!.paid_sgd, back!.variant, back!.refund_of], ['refund', 100, 'Dispute won', BUNDLE])
    assert.equal((await ledger(first)).rows[0]!.refunded, false, 'the studio has the money')
    assert.equal((await pkg(held.id)).active, false)

    const [item] = await bell((await paymentRow(held.intent)).id)
    assert.equal(item.title, 'Dispute won after all')
    assert.match(item.detail, /S\$100/)
  })

  test('RFD-74 a part lost to a dispute that is won after the rest was refunded leaves the Refund at what was refunded, and the studio can return what it holds again', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await bundle(who, on(3))
    const id = `dp_${randomUUID()}`
    await dispute(held.intent, on(10), id, 'lost', 6_000)
    await refunded(held.intent, on(33), 4_000, 10_000)
    assert.deepEqual([await figures(first), await figures(second)], [[100, 60, 40], [0, 40, -40]])
    assert.equal((await pkg(held.id)).active, false)

    await dispute(held.intent, on(63), id, 'won', 6_000)
    await dispute(held.intent, on(63), id, 'won', 6_000)
    assert.deepEqual([await figures(first), await figures(second), await figures(third)], [[100, 0, 100], [0, 40, -40], [0, 0, 0]])
    assert.equal((await bell((await paymentRow(held.intent)).id)).length, 1, 'an Admin is told the studio holds the rest')

    await call('POST', `/portal/admin/clients/${who.clientId}/packages/${held.id}/refund`, { reason: 'Settled with them' })
    await refunded(held.intent, on(64), 10_000)
    assert.deepEqual([await figures(second), await figures(third)], [[0, 40, -40], [0, 60, -60]])
    assert.equal((await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, held.purchaseId)))[0]!.amountPaidSgd, '0.00')
  })

  test('RFD-75 a dispute lost and then won on a payment the studio had already refunded brings no money back', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await bundle(who, on(3))
    const id = `dp_${randomUUID()}`
    await refunded(held.intent, on(10), 10_000)
    await dispute(held.intent, on(33), id, 'lost', 10_000)
    await dispute(held.intent, on(63), id, 'won', 10_000)
    assert.deepEqual([await figures(first), await figures(second), await figures(third)], [[100, 100, 0], [0, 0, 0], [0, 0, 0]])
    const row = await paymentRow(held.intent)
    assert.deepEqual([row.status, row.disputeStatus, row.refundReversals], ['refunded', 'won', []])
    assert.deepEqual(await bell(row.id), [])
  })

  test('RFD-77 a refund Stripe tells of late still counts on its own day when another on the same payment has failed since, whether it was the rest or a part', async () => {
    // The first refund, of S$30, fails before the second's own event arrives.
    const part = scenario()
    const who = await member()
    const held = await bundle(who, part.on(3))
    await refunded(held.intent, part.on(5), 3_000, 10_000)
    await refundUpdate(held.intent, part.on(63), { id: `re_${randomUUID()}`, amount: 3_000, status: 'failed' })
    // What the charge had returned that day: this one, and the one not yet failed.
    await refunded(held.intent, part.on(33), 7_000, 10_000)
    await refunded(held.intent, part.on(33), 7_000, 10_000)
    await refunded(held.intent, part.on(5), 3_000, 10_000)
    assert.deepEqual([await figures(part.first), await figures(part.second), await figures(part.third)], [[100, 30, 70], [0, 40, -40], [0, -30, 30]])
    assert.equal((await pkg(held.id)).active, true)

    // The two were the whole of it, so the studio holds the first one's amount.
    const rest = scenario()
    const other = await bundle(who, rest.on(3))
    await refunded(other.intent, rest.on(5), 3_000, 10_000)
    await refundUpdate(other.intent, rest.on(63), { id: `re_${randomUUID()}`, amount: 3_000, status: 'failed' })
    await refunded(other.intent, rest.on(33), 10_000)
    assert.deepEqual([await figures(rest.second), await figures(rest.third)], [[0, 70, -70], [0, -30, 30]])
    assert.equal((await pkg(other.id)).active, true, 'part of it is still the studio’s')

    // The one that failed was never heard of, and was made after the one that is late.
    const unheard = scenario()
    const last = await bundle(who, unheard.on(3))
    const made = Math.floor(unheard.on(40).getTime() / 1000)
    await deliver('charge.refund.updated', { id: `re_${randomUUID()}`, amount: 5_000, status: 'failed', created: made, payment_intent: last.intent }, unheard.on(63))
    await refunded(last.intent, unheard.on(33), 2_000, 10_000)
    assert.deepEqual([await figures(unheard.second), await figures(unheard.third)], [[0, 20, -20], [0, 0, 0]])
  })

  test('RFD-72 a refund that fails at Stripe no longer counts, an Admin is told until it is settled, and it can be refunded again', async () => {
    const { on, first, second, third } = scenario()
    const who = await member()
    const held = await bundle(who, on(3))
    await refunded(held.intent, on(10), 10_000)
    const re = { id: `re_${randomUUID()}`, amount: 10_000 }
    // Its bank reference, first: an update that says nothing about the money.
    await refundUpdate(held.intent, on(11), { ...re, status: 'succeeded' })
    assert.deepEqual(await figures(first), [100, 100, 0])
    const { id: paymentId } = await paymentRow(held.intent)
    assert.deepEqual(await bell(paymentId), [])

    await refundUpdate(held.intent, on(33), { ...re, status: 'failed' })
    // Said again, under its later name, and the refund's own event delivered once more.
    await refundUpdate(held.intent, on(33), { ...re, status: 'failed' }, 'refund.failed')
    await refunded(held.intent, on(10), 10_000)
    assert.deepEqual([await figures(first), await figures(second)], [[100, 100, 0], [0, -100, 100]])
    const l = await ledger({ from: first.from, to: second.to })
    assert.equal(new Set(l.rows.map(r => `${r.kind}:${r.id}`)).size, l.rows.length, 'rows a table can tell apart')
    assert.equal((await pkg(held.id)).active, false, 'what it ended stays ended')

    const [item] = await bell(paymentId)
    assert.equal(item.title, 'Refund failed')
    await call('POST', '/portal/attention/dismissals', { kind: 'refund_returned_to_studio', subject_id: paymentId }, 204)
    assert.deepEqual(await bell(paymentId), [])

    const before = stripe.callsTo('refunds.create').length
    await call('POST', `/portal/admin/clients/${who.clientId}/packages/${held.id}/refund`, { reason: 'New card' })
    const [asked] = stripe.callsTo('refunds.create').slice(before)
    assert.notEqual((asked!.args[1] as any).idempotencyKey, `refund:${held.intent}`, 'a new refund, not the failed one replayed')
    await refunded(held.intent, on(63), 10_000)
    assert.deepEqual(await figures(third), [0, 100, -100])
    assert.equal((await paymentRow(held.intent)).status, 'refunded')
    assert.equal((await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, held.purchaseId)))[0]!.amountPaidSgd, '0.00')
  })

  test('FIN-106 a refund that came back is among the Refunds, takes its amount off Out, and is found by what was refunded', async () => {
    const { on, first, second } = scenario()
    const who = await member()
    const held = await bundle(who, on(3))
    await refunded(held.intent, on(10), 10_000)
    await refundUpdate(held.intent, on(33), { id: `re_${randomUUID()}`, amount: 10_000, status: 'failed' })

    type Flow = Ledger & { in_sgd: number; out_sgd: number }
    const flow = async (query: Record<string, string>) => {
      const l = (await ledger(query)) as Flow
      return [l.in_sgd, l.out_sgd, l.rows.map(r => r.paid_sgd)]
    }
    assert.deepEqual(await flow(first), [100, 100, [-100, 100]])
    const queries: Record<string, string>[] = [{}, { side: 'refunds' }, { q: BUNDLE.toUpperCase() }, { q: 'refund failed' }]
    for (const query of queries) {
      assert.deepEqual(await flow({ ...second, ...query }), [0, -100, [100]], JSON.stringify(query))
    }
    assert.deepEqual(await flow({ ...first, to: second.to, q: BUNDLE }), [100, 0, [100, -100, 100]], 'the sale and both halves')
    assert.deepEqual((await ledger({ ...second, side: 'sales' })).rows, [], 'it is no sale')
  })

  test('RFD-73 a part refund that fails puts the money back on its day, and one that fails before we ever heard of it moves nothing but tells an Admin', async () => {
    const { on, second, third } = scenario()
    const who = await member()
    const held = await bundle(who, on(3))
    await refunded(held.intent, on(33), 3_000, 10_000)
    await refundUpdate(held.intent, on(63), { id: `re_${randomUUID()}`, amount: 3_000, status: 'failed' })
    assert.deepEqual([await figures(second), await figures(third)], [[0, 30, -30], [0, -30, 30]])
    assert.equal((await pkg(held.id)).active, true)

    const other = scenario()
    const unheard = await bundle(who, other.on(3))
    await refundUpdate(unheard.intent, other.on(9), { id: `re_${randomUUID()}`, amount: 10_000, status: 'canceled' })
    await refunded(unheard.intent, other.on(8), 10_000)
    assert.deepEqual(await figures(other.first), [100, 0, 100])
    assert.equal((await pkg(unheard.id)).active, true)
    assert.equal((await bell((await paymentRow(unheard.intent)).id)).length, 1)
  })

  /* ── what a row says ────────────────────────────────────────────────── */

  test('FIN-95 money held on unfinished purchases is less what went back in parts', async () => {
    const { on, first } = scenario()
    const held = async () => {
      const figure = (await overview(first)).held_on_open_purchases_sgd as number
      const { part_payments } = await call('GET', '/portal/admin/finance/attention')
      assert.equal(part_payments.held_sgd, figure, 'what needs attention says the same amount')
      return figure
    }
    const before = await held()
    const who = await member()
    const open = await sale(who, 'class_package', '300.00', on(3), { status: 'open', settled_at: null, amount_paid_sgd: '100.00' })
    const intent = await payment(who, open, 'class_package', '100.00', on(3))
    assert.equal((await held()) - before, 100)
    await refunded(intent, on(4), 3_000, 10_000)
    assert.equal((await held()) - before, 70)
  })

  test('FIN-96, FIN-97 a corporate sale names its package, one at S$0 is listed, and both keep their Entity when the member is permanently deleted', async () => {
    const { on, first, second } = scenario()
    const who = await member()
    const named = (name: string, price: string) =>
      fixtures.insertRow('corporate_packages', one.id, { name, price_sgd: price, entity_id: entityId, created_by_staff_id: admin.row.id })
    const paidFor = await named(`Offsite ${run}`, '500.00')
    const free = await named(`Taster ${run}`, '0.00')
    const intent = await paidCheckout(
      { kind: 'corporate_package', package_id: paidFor.id as string, client_id: who.clientId, amount_sgd: '500.00' },
      50_000,
      on(5),
    )
    const freeSale = await sale(who, 'corporate_package', '0.00', on(6))
    const { withTenant } = await import('../db')
    const { createCorporateRequest } = await import('../services/corporate/requests')
    await withTenant(one.id, () =>
      createCorporateRequest(one.id, { clientId: who.clientId, corporatePackageId: free.id as string, purchaseId: freeSale }),
    )
    await refunded(intent, on(33), 50_000)

    const read = async () => {
      const both = await ledger({ from: first.from, to: second.to })
      return both.rows.map(r => [r.type, r.variant, r.refund_of, r.paid_sgd, r.entity_id, r.refunded])
    }
    const expected = [
      ['refund', null, `Offsite ${run}`, -500, entityId, true],
      ['corporate', `Taster ${run}`, null, 0, entityId, false],
      ['corporate', `Offsite ${run}`, null, 500, entityId, true],
    ]
    assert.deepEqual(await read(), expected)
    await call('DELETE', `/portal/admin/clients/${who.clientId}/permanently`)
    assert.deepEqual(await read(), expected)
  })

  test('FIN-98 a Refund says what was refunded: a package, part of one, an Add-On and merch', async () => {
    const { on, first } = scenario()
    const who = await member()
    const held = await bundle(who, on(1))
    await refunded(held.intent, on(2), 2_000, 10_000)
    await refunded(held.intent, on(3), 10_000)
    const planned = await plan(who, on(4))
    await onDay(on(5), () => setAddOn(who, planned.id, 40, 'card'))
    const merch = await sale(who, 'merch', '25.00', on(6), { metadata: JSON.stringify({ item_name: 'Tote bag' }) })
    await refunded(await payment(who, merch, 'merch', '25.00', on(6)), on(7), 2_500)
    const l = await ledger(first)
    assert.deepEqual(
      l.rows.filter(r => r.type === 'refund').map(r => [r.refund_of, r.variant, r.paid_sgd]),
      [['Tote bag', null, -25], [BUNDLE, null, -80], [BUNDLE, 'Part refund', -20]],
    )
    assert.ok(l.rows.filter(r => r.type !== 'refund').every(r => r.refund_of === null))
    const { payments } = await call('GET', `/portal/admin/clients/${who.clientId}`)
    const addOn = payments.find((p: any) => p.amount_sgd === '40.00')
    await onDay(on(8), () =>
      call('POST', `/portal/admin/clients/${who.clientId}/purchases/${addOn.sale_refund.purchase_id}/refund`, { reason: 'Changed mind' }),
    )
    const window = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() }
    const everywhere = [...(await ledger(first)).rows, ...(await ledger(window)).rows]
    const row = everywhere.find(r => r.type === 'refund' && r.id === addOn.id)
    assert.equal(row?.refund_of, 'Cross-Location Add-On')
  })
})
