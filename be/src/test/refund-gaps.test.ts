import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { inFlightTogether } from './in-flight'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import { ownAccountId, stripeWebhookPath, type StripeFake } from './stripe-fake'

/**
 * Money that goes back some way other than the Refund button on a package bought
 * here: a package paid for before the studio came to the platform, a sale with
 * no package or booking behind it, a part returned from Stripe's dashboard, and a
 * member's bank taking a payment back.
 *
 * Over HTTP, as staff press it and as Stripe delivers it, with Stripe itself the
 * in-process fake.
 */
describe('money that goes back another way', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const HOUR = 3_600_000
  const DAY = 24 * HOUR

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let finance!: typeof import('../services/finance/list')
  let stripe!: StripeFake
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let coach!: Staff
  let instructor!: Staff
  let place!: { locationId: string; roomId: string }
  let classTypeId!: string
  let entityId!: string
  let bundleId!: string

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>

  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))

  /* ── requests ───────────────────────────────────────────────────────── */

  async function call(method: string, headers: Record<string, string>, path: string, body?: unknown) {
    const res = await harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, text, body: (text ? JSON.parse(text) : {}) as Record<string, any> }
  }
  type Reply = Awaited<ReturnType<typeof call>>
  const expect = (res: Reply, status: number, error?: string) => {
    assert.deepEqual([res.status, res.body.error], [status, error], res.text)
    return res.body
  }

  const profile = async (who: Member) => expect(await call('GET', admin.headers, `/portal/admin/clients/${who.clientId}`), 200)
  const card = async (who: Member, id: string) => {
    const p = await profile(who)
    return [...p.packages, ...p.past_packages].find((x: any) => x.id === id)
  }
  const refundPackage = (who: Member, id: string) =>
    call('POST', admin.headers, `/portal/admin/clients/${who.clientId}/packages/${id}/refund`, { reason: 'Moving away' })
  const refundSale = (who: Member, purchaseId: string, by = admin) =>
    call('POST', by.headers, `/portal/admin/clients/${who.clientId}/purchases/${purchaseId}/refund`, { reason: 'Wrong size' })

  /** An event as Stripe sends it, to a studio's own endpoint. */
  const deliver = async (type: string, object: Record<string, unknown>, to: Tenant = one, created = Date.now()) =>
    (
      await harness.app.request(stripeWebhookPath(to.slug), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=fake' },
        body: JSON.stringify({ id: `evt_${randomUUID()}`, type, created: Math.floor(created / 1000), data: { object } }),
      })
    ).status

  /** `charge.refunded`: Stripe states what has gone back on the charge in all so far. */
  const refunded = (intent: string, returnedCents: number, cents = 10_000, created?: number) =>
    deliver(
      'charge.refunded',
      { id: `ch_${intent}`, payment_intent: intent, amount: cents, amount_captured: cents, amount_refunded: returnedCents, metadata: {} },
      one,
      created,
    )

  const dueBy = Math.floor((Date.now() + 9 * DAY) / 1000)
  const dispute = (
    event: 'created' | 'updated' | 'closed',
    d: { id: string; intent: string; status: string; cents?: number },
    to?: Tenant,
  ) =>
    deliver(
      `charge.dispute.${event}`,
      {
        id: d.id,
        payment_intent: d.intent,
        status: d.status,
        amount: d.cents ?? 10_000,
        created: Math.floor(Date.now() / 1000),
        evidence_details: { due_by: dueBy },
      },
      to,
    )

  /* ── state ──────────────────────────────────────────────────────────── */

  const pkg = async (id: string) =>
    (await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id)))[0]!
  const purchase = async (id: string) =>
    (await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, id)))[0]!
  const paymentRow = async (intent: string) =>
    (await harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.paymentIntentId, intent)))[0]!
  const bookingState = async (id: string) =>
    (await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, id)))[0]!.state

  /** What Finance says left the studio for one sale, by the row's own id: `[S$, name]`, oldest first. */
  const moneyOut = async (idPrefix: string, from = Date.now() - 400 * DAY, to = Date.now() + HOUR) => {
    const { rows } = await finance.getFinance(one.id, { from: new Date(from), to: new Date(to), types: ['refund'] })
    return rows
      .filter(r => r.id.startsWith(idPrefix))
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
      .map(r => [r.paid_sgd, r.variant])
  }

  /* ── what members hold ──────────────────────────────────────────────── */

  const sale = (who: Member, kind: string, over: Record<string, unknown> = {}) =>
    fixtures.insertRow('purchases', one.id, {
      client_id: who.clientId,
      kind,
      total_sgd: '100.00',
      amount_paid_sgd: '100.00',
      status: 'paid',
      settled_at: new Date(Date.now() - 300 * DAY).toISOString(),
      metadata: JSON.stringify({ item_name: 'Tote bag' }),
      ...over,
    })
  const payment = async (who: Member, purchaseId: unknown, kind: string, over: Record<string, unknown> = {}) => {
    const intent = `pi_${randomUUID()}`
    await fixtures.insertRow('stripe_payments', one.id, {
      payment_intent_id: intent,
      purchase_id: purchaseId,
      amount_sgd: '100.00',
      kind,
      client_id: who.clientId,
      status: 'succeeded',
      provider: 'stripe',
      provider_account_id: ownAccountId(one),
      ...over,
    })
    return intent
  }
  const held = async (who: Member, over: Record<string, unknown> = {}) =>
    (
      await fixtures.insertRow('client_packages', one.id, {
        client_id: who.clientId,
        kind: 'credit_bundle',
        source_class_package_id: bundleId,
        validity_days: 90,
        credits_or_sessions_remaining: 10,
        expires_at: new Date(Date.now() + 40 * DAY).toISOString(),
        active: true,
        amount_paid_sgd: '100.00',
        list_price_sgd: '100.00',
        ...over,
      })
    ).id as string
  const plan = (who: Member, over: Record<string, unknown> = {}) =>
    held(who, {
      kind: 'unlimited',
      source_class_package_id: null,
      location_id: place.locationId,
      duration_months: 3,
      validity_days: null,
      credits_or_sessions_remaining: null,
      ...over,
    })
  /** A package bought here, by one card payment of S$100. */
  const bought = async (who: Member) => {
    const purchaseId = (await sale(who, 'class_package')).id as string
    return { purchaseId, intent: await payment(who, purchaseId, 'class_package'), id: await held(who, { purchase_id: purchaseId }) }
  }

  let slots = 0
  const addClass = async () => {
    const startsAt = new Date(Date.now() + 3 * DAY + slots++ * 2 * HOUR)
    const row = await fixtures.insertRow('classes', one.id, {
      class_type_id: classTypeId,
      main_instructor_id: coach.row.id,
      location_id: place.locationId,
      room_id: place.roomId,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
      capacity_online: 10,
      credit_cost: 1,
      lifecycle: 'active',
    })
    return row.id as string
  }
  /** Book a class of its own, three days out or later, on this package. */
  const book = async (who: Member, packageId: string) =>
    call('POST', who.headers, '/me/bookings/class', { class_id: await addClass(), client_package_id: packageId })

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    finance = inTenantContext(await import('../services/finance/list'))
    fixtures = memberFixtures(harness, schema, `refund-gaps-${run}.test`)
    one = harness.tenants.one
    two = harness.tenants.two
    stripe = (await import('./stripe-fake')).installStripeFake()
    stripe.ownAccount(one)
    stripe.ownAccount(two)
    stripe.reply('refunds.create', {})
    stripe.reply('webhooks.constructEvent', (body: unknown) => JSON.parse(String(body)))

    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
    coach = await fixtures.staffAt(one, fixtures.at('coach'), 'instructor')
    await fixtures.insertRow('instructors', one.id, { staff_user_id: coach.row.id, permissions: '{schedule_classes,take_pt_bookings,manage_rosters}' })
    const location = await fixtures.insertRow('locations', one.id, { name: `Gaps premises ${run}` })
    const room = await fixtures.insertRow('rooms', one.id, { location_id: location.id, name: `Gaps room ${run}` })
    place = { locationId: location.id as string, roomId: room.id as string }
    const [entity] = await harness.db.select().from(schema.entities).where(eq(schema.entities.tenantId, one.id)).limit(1)
    entityId = entity!.id
    classTypeId = (await fixtures.insertRow('class_types', one.id, { name: `Gaps type ${run}`, entity_id: entity!.id })).id as string
    bundleId = (await fixtures.insertRow('class_packages', one.id, { name: `Gaps bundle ${run}`, entity_id: entity!.id })).id as string
  })

  after(async () => {
    stripe?.restore()
    if (!harness) return
    // A request and its session point at each other; the cleanup below cannot untie that.
    await harness.db.execute(sql`
      UPDATE pt_requests SET scheduled_pt_session_id = NULL
      WHERE client_id IN (SELECT id FROM clients WHERE email LIKE ${`%@refund-gaps-${run}.test`})`)
    await fixtures.cleanup()
    await harness.close()
  })

  /* ── paid for before the studio came to the platform ────────────────── */

  test('RFD-56 a live package imported with no sale behind it is marked refunded by hand: Voided, its bookings cancelled, money out in Finance, once', async () => {
    const who = await member()
    const soldAt = new Date(Date.now() - 60 * DAY).toISOString()
    const id = await plan(who, { cross_location_paid_sgd: '30.00', purchased_at: soldAt })
    const booking = expect(await book(who, id), 201).booking_id

    const before = await card(who, id)
    assert.deepEqual(
      [before.refundable, before.paid_elsewhere, before.refund_by_hand, before.refund_amount_sgd, before.refund_includes_add_on],
      [true, true, true, '130.00', true],
    )
    const asked = stripe.callsTo('refunds.create').length
    const pressed = await Promise.all([refundPackage(who, id), refundPackage(who, id)])
    assert.deepEqual(pressed.map(r => r.status).sort(), [200, 409], pressed.map(r => r.text).join(' '))
    const done = pressed.find(r => r.status === 200)!.body
    assert.deepEqual([done.complete, done.by_hand], [true, true])
    assert.equal(stripe.callsTo('refunds.create').length, asked, 'Stripe never held this money')

    const row = await pkg(id)
    assert.equal(row.active, false)
    assert.equal(await bookingState(booking), 'cancelled')
    const sold = await purchase(row.purchaseId!)
    assert.deepEqual([sold.status, sold.totalSgd, sold.sourceSaleId], ['refunded', '130.00', id])
    assert.equal(sold.createdAt.toISOString(), soldAt, 'dated when it was sold')
    assert.deepEqual(await harness.db.select().from(schema.receipts).where(eq(schema.receipts.purchaseId, sold.id)), [])
    assert.deepEqual(await moneyOut(sold.id), [[-130, null]])

    const gone = await card(who, id)
    assert.deepEqual([gone.voided, gone.refundable], [true, false])
    expect(await refundPackage(who, id), 409, 'already_refunded')
  })

  test('RFD-57 an imported package whose old sale came with it is refunded on that sale, and a free one is not offered', async () => {
    const who = await member()
    const old = (await sale(who, 'class_package', { amount_paid_sgd: '0.00', source_sale_id: 'old-77', offline_method: 'cash' })).id as string
    const id = await held(who, { purchase_id: old })
    assert.equal((await card(who, id)).paid_elsewhere, true)

    expect(await refundPackage(who, id), 200)
    const sold = await purchase(old)
    assert.equal(sold.status, 'refunded')
    assert.ok(sold.refundedAt)
    assert.deepEqual(await moneyOut(old), [[-100, null]])

    const free = await held(who, { amount_paid_sgd: '0.00' })
    const freeCard = await card(who, free)
    assert.deepEqual([freeCard.refundable, freeCard.paid_elsewhere], [false, false])
    expect(await refundPackage(who, free), 400, 'purchase_not_refundable')
    // A trial got here for nothing, that staff put a paid Add-On on: it was not paid for elsewhere.
    const trial = await plan(who, { amount_paid_sgd: '0.00', is_trial: true, cross_location_paid_sgd: '60.00' })
    assert.equal((await card(who, trial)).paid_elsewhere, false)
    // What goes back is what the old sale came to, not an Add-On staff have put on since.
    const older = (await sale(who, 'class_package', { amount_paid_sgd: '0.00', source_sale_id: 'old-78' })).id
    const topped = await plan(who, { purchase_id: older, cross_location_paid_sgd: '60.00' })
    const toppedCard = await card(who, topped)
    assert.deepEqual([toppedCard.refund_amount_sgd, toppedCard.refund_includes_add_on], ['100.00', false])
    // A past one, and a private-session one: marked the same way.
    const past = await held(who, {
      kind: 'pt',
      source_class_package_id: null,
      active: false,
      credits_or_sessions_remaining: 0,
      expires_at: new Date(Date.now() - 30 * DAY).toISOString(),
    })
    assert.equal((await card(who, past)).paid_elsewhere, true)
    expect(await refundPackage(who, past), 200)
    assert.equal((await card(who, past)).voided, true)
    assert.equal((await purchase((await pkg(past)).purchaseId!)).kind, 'pt_package')
    assert.equal((await card(who, (await bought(who)).id)).paid_elsewhere, false, 'one bought here is refunded through Stripe')
  })

  /* ── sold with no package or booking of its own ─────────────────────── */

  test('RFD-58 Merch paid by card is refunded from the payments list through Stripe, and only what has no other Refund button is', async () => {
    const who = await member()
    const tote = (await sale(who, 'merch')).id as string
    const intent = await payment(who, tote, 'merch')
    const listed = async () => (await profile(who)).payments.find((p: any) => p.item_name === 'Tote bag' && p.kind === 'merch')
    assert.deepEqual((await listed()).sale_refund, {
      purchase_id: tote,
      purchase_kind: 'merch',
      amount_sgd: '100.00',
      payment_count: 1,
      by_hand: false,
    })

    const mine = await bought(who)
    expect(await refundSale(who, mine.purchaseId), 400, 'purchase_not_refundable')
    assert.equal((await pkg(mine.id)).active, true)
    assert.ok((await profile(who)).payments.every((p: any) => p.kind === 'merch' || p.sale_refund === null))
    expect(await refundSale(await member(), tote), 404, 'purchase_not_found')
    assert.equal((await refundSale(who, tote, instructor)).status, 403)

    const reply = expect(await refundSale(who, tote), 200)
    assert.deepEqual([reply.complete, reply.by_hand, reply.covered_payment_count], [true, false, 1])
    assert.equal((stripe.callsTo('refunds.create').at(-1)!.args[0] as any).payment_intent, intent)
    const waiting = await listed()
    assert.deepEqual([waiting.refund_processing, waiting.sale_refund], [true, null], 'on its way, and not to be asked for twice')

    assert.equal(await refunded(intent, 10_000), 200)
    assert.equal((await purchase(tote)).status, 'refunded')
    assert.equal((await listed()).status, 'refunded')
  })

  test('RFD-59 refunding an Add-On bought on its own takes it off the plan; one the plan was bought with, or bought twice, stays', async () => {
    const who = await member()
    const addOnFor = async (planId: string) => {
      const id = (await sale(who, 'cross_location_add_on')).id as string
      return { id, intent: await payment(who, id, 'class_package', { client_package_id: planId }) }
    }
    const single = await plan(who, { cross_location_paid_sgd: '100.00' })
    const only = await addOnFor(single)
    expect(await refundSale(who, only.id), 200)
    assert.equal((await pkg(single)).crossLocationPaidSgd, '100.00', 'not before the money is back')
    assert.equal(await refunded(only.intent, 10_000), 200)
    const after = await pkg(single)
    assert.deepEqual([after.crossLocationPaidSgd, after.active], [null, true], 'the plan itself runs on')

    const twice = await plan(who, { cross_location_paid_sgd: '100.00' })
    const first = await addOnFor(twice)
    const second = await addOnFor(twice)
    assert.equal(await refunded(second.intent, 10_000), 200)
    assert.equal((await pkg(twice)).crossLocationPaidSgd, '100.00', 'the other sale still stands')
    assert.equal(await refunded(first.intent, 10_000), 200)
    assert.equal((await pkg(twice)).crossLocationPaidSgd, null)

    const together = (await sale(who, 'class_package', { metadata: JSON.stringify({ cross_location_sgd: '40.00' }) })).id
    const withOne = await plan(who, { cross_location_paid_sgd: '40.00', purchase_id: together })
    const extra = await addOnFor(withOne)
    assert.equal(await refunded(extra.intent, 10_000), 200)
    assert.equal((await pkg(withOne)).crossLocationPaidSgd, '40.00')
  })

  test('NTF-90 the email for a refunded Add-On says what the plan stops covering, and only when the Add-On came off it', async () => {
    const mailed = async (who: Member) =>
      harness.db
        .select()
        .from(schema.emailLog)
        .where(and(eq(schema.emailLog.recipientUserId, who.clientId), eq(schema.emailLog.templateSlug, 'purchase_refunded')))
    const addOnFor = async (who: Member, planId: string) => {
      const id = (await sale(who, 'cross_location_add_on', { metadata: JSON.stringify({ item_name: 'Cross-Location Add-On' }) })).id
      return payment(who, id, 'class_package', { client_package_id: planId })
    }

    const who = await member()
    assert.equal(await refunded(await addOnFor(who, await plan(who, { cross_location_paid_sgd: '100.00' })), 10_000), 200)
    const [told, ...more] = await mailed(who)
    assert.deepEqual(more, [])
    assert.doesNotMatch(told!.bodyRendered, /Nothing else on your account has changed/)
    assert.match(told!.bodyRendered, new RegExp(`Your plan now covers only Gaps premises ${run}`))

    // Bought twice: the plan keeps the other one, so nothing it covers has ended.
    const twice = await member()
    const planId = await plan(twice, { cross_location_paid_sgd: '100.00' })
    await addOnFor(twice, planId)
    assert.equal(await refunded(await addOnFor(twice, planId), 10_000), 200)
    assert.match((await mailed(twice))[0]!.bodyRendered, /Nothing else on your account has changed/)
  })

  test('RFD-71 a corporate package is refunded from the payments list, closing its unscheduled request, however many payments the member has made since', async () => {
    const who = await member()
    const long = new Date(Date.now() - 500 * DAY).toISOString()
    const purchaseId = (await sale(who, 'corporate_package', { metadata: JSON.stringify({ item_name: 'Team day' }) })).id as string
    const intent = await payment(who, purchaseId, 'corporate_package', { created_at: long })
    const request = await fixtures.insertRow('corporate_requests', one.id, {
      client_id: who.clientId,
      purchase_id: purchaseId,
      status: 'pending',
    })
    const busy = (await sale(who, 'class_package')).id
    for (let i = 0; i < 50; i++) await payment(who, busy, 'class_package', { amount_sgd: '2.00' })

    const listed = (await profile(who)).payments.find((p: any) => p.item_name === 'Team day')
    assert.equal(listed.sale_refund.purchase_kind, 'corporate_package')
    expect(await refundSale(who, purchaseId), 200)
    assert.equal(await refunded(intent, 10_000), 200)
    const [closed] = await harness.db
      .select()
      .from(schema.corporateRequests)
      .where(eq(schema.corporateRequests.id, request.id as string))
    assert.equal(closed!.status, 'cancelled')
  })

  /* ── a part returned from Stripe's dashboard ────────────────────────── */

  test('FIN-84 each Part Refund is money out on its own day and ends nothing; a Refund of the rest carries only what was left', async () => {
    const who = await member()
    const { id, intent } = await bought(who)
    const rowId = (await paymentRow(intent)).id
    const long = Date.now() - 200 * DAY
    const later = Date.now() - 100 * DAY

    assert.equal(await refunded(intent, 3_000, 10_000, later), 200)
    // Sent before it and delivered after: Stripe promises no order. And one sent again.
    assert.equal(await refunded(intent, 1_000, 10_000, long), 200)
    assert.equal(await refunded(intent, 3_000, 10_000, later), 200)
    assert.deepEqual(await moneyOut(rowId), [[-30, 'Part refund']])
    assert.equal(await refunded(intent, 4_500), 200)
    assert.deepEqual(await moneyOut(rowId), [[-30, 'Part refund'], [-15, 'Part refund']])
    assert.deepEqual(await moneyOut(rowId, later - DAY, later + DAY), [[-30, 'Part refund']], 'each in its own month')

    const paid = (await profile(who)).payments[0]
    assert.deepEqual([paid.status, paid.part_refunded_sgd], ['succeeded', '45.00'])
    expect(await book(who, id), 201)
    assert.equal((await card(who, id)).refund_amount_sgd, '55.00')

    assert.equal(await refunded(intent, 10_000), 200)
    assert.equal((await pkg(id)).active, false)
    assert.deepEqual(await moneyOut(rowId), [[-30, 'Part refund'], [-15, 'Part refund'], [-55, null]])
  })

  test('FIN-85 a card given back in two parts before the sale settled on another is no money out: it was never part of the sale', async () => {
    const who = await member()
    const purchaseId = (await sale(who, 'merch', { status: 'open', settled_at: null, amount_paid_sgd: '100.00' })).id as string
    const early = await payment(who, purchaseId, 'merch')
    await payment(who, purchaseId, 'merch')
    assert.equal(await refunded(early, 3_000), 200)
    assert.equal(await refunded(early, 10_000), 200)
    await harness.db
      .update(schema.purchases)
      .set({ status: 'paid', settledAt: new Date(Date.now() + 1000) })
      .where(eq(schema.purchases.id, purchaseId))
    assert.deepEqual(await moneyOut((await paymentRow(early)).id), [])
  })

  /* ── the member's bank wants it back ────────────────────────────────── */

  test('RFD-60 while a payment is disputed its package pays for nothing new, a booking already made stands, and winning lifts it', async () => {
    const who = await member()
    const { id, intent } = await bought(who)
    const kept = expect(await book(who, id), 201).booking_id
    const d = { id: `dp_${randomUUID()}`, intent }

    assert.equal(await dispute('created', { ...d, status: 'needs_response' }), 200)
    expect(await book(who, id), 409, 'package_payment_disputed')
    assert.equal((await card(who, id)).payment_disputed, true)
    const mine = expect(await call('GET', who.headers, '/me/packages'), 200).client_packages[0]
    assert.deepEqual([mine.payment_disputed, mine.refund_in_progress], [true, false])
    assert.equal((await profile(who)).payments[0].dispute, 'open')

    assert.equal(await dispute('updated', { ...d, status: 'under_review' }), 200)
    // The first event again, late: the studio has answered since.
    assert.equal(await dispute('created', { ...d, status: 'needs_response' }), 200)
    assert.equal((await paymentRow(intent)).disputeStatus, 'under_review')
    expect(await book(who, id), 409, 'package_payment_disputed')

    assert.equal(await dispute('closed', { ...d, status: 'won' }), 200)
    assert.equal(await dispute('updated', { ...d, status: 'under_review' }), 200)
    expect(await book(who, id), 201)
    assert.equal(await bookingState(kept), 'confirmed')
    assert.equal((await profile(who)).payments[0].dispute, null)
  })

  test('RFD-61 losing a dispute over the whole payment ends the package as a Refund does, once, and says why', async () => {
    const who = await member()
    const { id, intent, purchaseId } = await bought(who)
    const booking = expect(await book(who, id), 201).booking_id
    const d = { id: `dp_${randomUUID()}`, intent }
    const asked = stripe.callsTo('refunds.create').length

    assert.equal(await dispute('created', { ...d, status: 'needs_response' }), 200)
    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)
    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)

    assert.equal((await pkg(id)).active, false)
    assert.equal((await purchase(purchaseId)).status, 'refunded')
    assert.equal(await bookingState(booking), 'cancelled')
    assert.equal(stripe.callsTo('refunds.create').length, asked, 'the bank already took it')
    const row = await paymentRow(intent)
    assert.deepEqual(await moneyOut(row.id), [[-100, null]])
    assert.equal((await profile(who)).payments[0].dispute, 'lost')
    const logged = await harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, row.id), eq(schema.auditLog.action, 'payment_dispute_lost')))
    assert.equal(logged.length, 1)
  })

  test('RFD-62 losing a dispute over part of a payment is a Part Refund: the package works again', async () => {
    const who = await member()
    const { id, intent } = await bought(who)
    const d = { id: `dp_${randomUUID()}`, intent, cents: 2_500 }
    assert.equal(await dispute('created', { ...d, status: 'needs_response' }), 200)
    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)
    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)
    assert.deepEqual(await moneyOut((await paymentRow(intent)).id), [[-25, 'Part refund']])
    expect(await book(who, id), 201)

    // Then the rest goes back from the dashboard: Stripe counts only its own S$75.
    assert.equal(await refunded(intent, 7_500), 200)
    assert.equal((await pkg(id)).active, false, 'nothing of it is left')
  })

  test('RFD-70 a disputed package is refused on every other path that spends: staff booking, a private-session request, scheduling one, a manual session and an Add-On', async () => {
    const who = await member()
    const hold = async (intent: string) =>
      assert.equal(await dispute('created', { id: `dp_${randomUUID()}`, intent, status: 'needs_response' }), 200)
    const REFUSED = 'package_payment_disputed'

    // Private sessions first, while it is the only package they hold.
    const ptSource = await fixtures.insertRow('pt_packages', one.id, {
      name: `Gaps PT ${randomUUID().slice(0, 8)}`,
      session_type: '1on1',
      num_sessions: 10,
      validity_days: 90,
      entity_id: entityId,
    })
    const ptSale = (await sale(who, 'pt_package')).id as string
    const ptIntent = await payment(who, ptSale, 'pt_package')
    const pt = await held(who, { kind: 'pt', source_class_package_id: null, source_pt_package_id: ptSource.id, purchase_id: ptSale })
    const request = () =>
      call('POST', who.headers, '/me/pt-sessions/request', {
        classTypeId,
        locationId: place.locationId,
        sessionType: '1on1',
        clientPackageId: pt,
        slots: [{ proposedDate: new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10), startTime: '09:00' }],
      })
    const session = () => {
      const startsAt = new Date(Date.now() + 20 * DAY + slots++ * 2 * HOUR)
      return {
        location_id: place.locationId,
        room_id: place.roomId,
        instructor_id: coach.row.id,
        starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + HOUR).toISOString(),
        instructor_pay_sgd: 60,
      }
    }
    const waiting = expect(await request(), 201).pt_request_id
    await hold(ptIntent)
    expect(await request(), 409, REFUSED)
    expect(await call('POST', admin.headers, `/portal/admin/pt-sessions/${waiting}/schedule`, session()), 409, REFUSED)
    expect(
      await call('POST', admin.headers, '/portal/admin/pt-sessions/manual', {
        ...session(),
        session_type: '1on1',
        members: [{ client_id: who.clientId, client_package_id: pt }],
      }),
      409,
      REFUSED,
    )

    const mine = await bought(who)
    await hold(mine.intent)
    const open = await addClass()
    expect(await call('POST', admin.headers, `/portal/admin/schedule/classes/${open}/bookings`, { client_id: who.clientId }), 409, REFUSED)

    const planSale = (await sale(who, 'class_package')).id as string
    const planIntent = await payment(who, planSale, 'class_package')
    const planId = await plan(who, { purchase_id: planSale })
    await hold(planIntent)
    expect(await call('POST', who.headers, '/me/checkout/cross-location/quote', { client_package_id: planId }), 409, REFUSED)
  })

  test('RFD-66 losing a dispute over one of two cards keeps the package on hold until the other is refunded', async () => {
    const who = await member()
    const purchaseId = (await sale(who, 'class_package', { total_sgd: '200.00', amount_paid_sgd: '200.00' })).id
    const [a, b] = [await payment(who, purchaseId, 'class_package'), await payment(who, purchaseId, 'class_package')]
    const id = await held(who, { purchase_id: purchaseId })
    const d = { id: `dp_${randomUUID()}`, intent: a! }

    assert.equal(await dispute('created', { ...d, status: 'needs_response' }), 200)
    expect(await refundPackage(who, id), 409, 'package_payment_disputed')
    assert.equal((await paymentRow(b!)).refundRequestedAt, null, 'the other card is not returned behind a refusal')

    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)
    assert.equal((await pkg(id)).active, true, 'the studio still holds half')
    expect(await book(who, id), 409, 'package_payment_disputed')

    expect(await refundPackage(who, id), 200)
    assert.equal(await refunded(b!, 10_000), 200)
    assert.equal((await pkg(id)).active, false)
  })

  test('RFD-81 the payment of a card lost to a dispute delivered again leaves a Purchase settled by two cards paid, and grants nothing more', async () => {
    const who = await member()
    const metadata = { kind: 'class_package', client_id: who.clientId, package_id: bundleId, amount_sgd: '200.00', item_name: 'Ten classes' }
    const purchaseId = (
      await sale(who, 'class_package', { total_sgd: '200.00', amount_paid_sgd: '200.00', metadata: JSON.stringify(metadata) })
    ).id as string
    const [a, b] = [await payment(who, purchaseId, 'class_package'), await payment(who, purchaseId, 'class_package')]
    const id = await held(who, { purchase_id: purchaseId, amount_paid_sgd: '200.00' })
    assert.equal(await dispute('closed', { id: `dp_${randomUUID()}`, intent: a, status: 'lost' }), 200)
    const before = await purchase(purchaseId)
    assert.deepEqual([before.status, before.amountPaidSgd], ['paid', '100.00'], 'the other card is still held')

    const replayed = await deliver('checkout.session.completed', {
      id: `cs_${a}`,
      payment_intent: a,
      payment_status: 'paid',
      amount_total: 10_000,
      metadata: { ...metadata, purchase_id: purchaseId, tenant_id: one.id },
    })
    assert.equal(replayed, 200)

    const after = await purchase(purchaseId)
    assert.deepEqual([after.status, after.amountPaidSgd], ['paid', '100.00'], 'the member would be asked to pay again')
    assert.equal((await paymentRow(a)).status, 'refunded')
    const packages = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.clientId, who.clientId))
    assert.deepEqual(packages.map(p => p.id), [id])

    // And the other card can still be returned, which ends the package.
    expect(await refundPackage(who, id), 200)
    assert.equal(await refunded(b, 10_000), 200)
    assert.equal((await purchase(purchaseId)).status, 'refunded')
    assert.equal((await pkg(id)).active, false)
  })

  test('RFD-67 an inquiry is not yet a dispute: the package is on hold, and the studio can settle it with a Refund', async () => {
    const who = await member()
    const { id, intent } = await bought(who)
    assert.equal(await dispute('created', { id: `dp_${randomUUID()}`, intent, status: 'warning_needs_response' }), 200)
    expect(await book(who, id), 409, 'package_payment_disputed')
    expect(await refundPackage(who, id), 200)
  })

  test('RFD-68 a dispute over a whole foreign-card payment that converts back a little short still ends the package', async () => {
    const who = await member()
    const { id, intent } = await bought(who)
    assert.equal(await dispute('closed', { id: `dp_${randomUUID()}`, intent, status: 'lost', cents: 9_500 }), 200)
    assert.equal((await pkg(id)).active, false)
    assert.deepEqual(await moneyOut((await paymentRow(intent)).id), [[-100, null]])
  })

  test('RFD-69 a part lost to a dispute that Stripe later turns into a win comes back into Finance', async () => {
    const who = await member()
    const { intent } = await bought(who)
    const d = { id: `dp_${randomUUID()}`, intent, cents: 2_500 }
    const rowId = (await paymentRow(intent)).id
    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)
    assert.deepEqual(await moneyOut(rowId), [[-25, 'Part refund']])
    assert.equal(await dispute('closed', { ...d, status: 'won' }), 200)
    assert.equal(await dispute('closed', { ...d, status: 'lost' }), 200)
    assert.deepEqual(await moneyOut(rowId), [])
  })

  test('RFD-78 staff editing an Add-On, or moving its plan, while it is refunded wait their turn: neither side is aborted', async () => {
    const elsewhere = (await fixtures.insertRow('locations', one.id, { name: `Elsewhere ${run}` })).id as string
    const edits = [
      ['cross-location', { paid_sgd: 90, reason: 'Counter' }],
      ['location', { location_id: elsewhere, reason: 'Wrong studio' }],
    ] as const
    for (const [path, body] of edits) {
      const who = await member()
      const planId = await plan(who, { cross_location_paid_sgd: '100.00' })
      const purchaseId = (await sale(who, 'cross_location_add_on')).id as string
      await payment(who, purchaseId, 'class_package', { client_package_id: planId })
      const [edited] = await inFlightTogether(
        harness.db,
        // What a Refund of the Add-On holds first.
        sql`SELECT id FROM purchases WHERE id = ${purchaseId}`,
        [() => call('POST', admin.headers, `/portal/admin/clients/${who.clientId}/packages/${planId}/${path}`, body)],
        {
          // And what it takes next: free, or the edit holds it while waiting for the Refund.
          beforeLettingGo: holder =>
            holder.execute(sql`SELECT id FROM client_packages WHERE id = ${planId} FOR UPDATE NOWAIT`).then(() => undefined),
        },
      )
      expect(edited!, 200)
    }
  })

  /** Stripe refusing to return a charge it has already returned, and what it says of that charge when asked. */
  const alreadyRefunded = async (charge: { refundedCents: number; on: Date }, press: () => Promise<Reply>) => {
    stripe.reply('refunds.create', () => {
      throw Object.assign(new Error('Charge has already been refunded.'), {
        type: 'StripeInvalidRequestError',
        code: 'charge_already_refunded',
        statusCode: 400,
      })
    })
    stripe.reply('paymentIntents.retrieve', (id: unknown) => ({
      id,
      latest_charge: {
        id: `ch_${String(id)}`,
        amount: 10_000,
        amount_captured: 10_000,
        amount_refunded: charge.refundedCents,
        refunds: { data: [{ created: Math.floor(charge.on.getTime() / 1000) }] },
      },
    }))
    try {
      return await press()
    } finally {
      stripe.reply('refunds.create', {})
      stripe.reply('paymentIntents.retrieve', undefined)
    }
  }

  test('RFD-79 a payment Stripe has already returned, whose event never came, is refunded when staff press Refund: once, on the day it went back', async () => {
    const who = await member()
    const { id, intent, purchaseId } = await bought(who)
    const booking = expect(await book(who, id), 201).booking_id
    const on = new Date(Math.floor(Date.now() / 1000) * 1000 - 20 * DAY)

    const done = expect(await alreadyRefunded({ refundedCents: 10_000, on }, () => refundPackage(who, id)), 200)
    assert.equal(done.complete, true)
    assert.equal((await pkg(id)).active, false)
    assert.equal(await bookingState(booking), 'cancelled')
    assert.equal((await purchase(purchaseId)).status, 'refunded')
    const row = await paymentRow(intent)
    assert.deepEqual([row.status, row.refundedAt?.toISOString()], ['refunded', on.toISOString()])
    assert.deepEqual(await moneyOut(row.id), [[-100, null]])

    // The lost event turning up after all, and a second press, change nothing.
    assert.equal(await refunded(intent, 10_000), 200)
    assert.deepEqual(await moneyOut(row.id), [[-100, null]])
    expect(await refundPackage(who, id), 409, 'already_refunded')
  })

  test('RFD-80 Stripe refusing a Refund it does not confirm as already made in full ends nothing', async () => {
    const who = await member()
    const { id, intent, purchaseId } = await bought(who)
    const refused = await alreadyRefunded({ refundedCents: 4_000, on: new Date() }, () => refundPackage(who, id))
    assert.equal(refused.status, 500, refused.text)
    assert.equal((await pkg(id)).active, true)
    assert.equal((await purchase(purchaseId)).status, 'paid')
    assert.equal((await paymentRow(intent)).status, 'succeeded')
  })

  test('RFD-88 the first card of a Refund confirmed by Stripe while staff are still returning the second waits its turn: neither fails, and the package ends', async () => {
    const who = await member()
    const purchaseId = (await sale(who, 'class_package', { total_sgd: '200.00', amount_paid_sgd: '200.00' })).id as string
    await payment(who, purchaseId, 'class_package')
    await payment(who, purchaseId, 'class_package')
    const id = await held(who, { purchase_id: purchaseId })

    const asked: string[] = []
    let reach!: () => void
    let release!: () => void
    const reached = new Promise<void>(resolve => (reach = resolve))
    const released = new Promise<void>(resolve => (release = resolve))
    stripe.reply('refunds.create', async (args: unknown) => {
      asked.push((args as { payment_intent: string }).payment_intent)
      if (asked.length === 1) return {}
      reach()
      await released
      // The second card turns out to be back already, so this Refund returns it here and now.
      throw Object.assign(new Error('Charge has already been refunded.'), {
        type: 'StripeInvalidRequestError',
        code: 'charge_already_refunded',
        statusCode: 400,
      })
    })
    stripe.reply('paymentIntents.retrieve', (intent: unknown) => ({
      id: intent,
      latest_charge: { id: `ch_${String(intent)}`, amount: 10_000, amount_captured: 10_000, amount_refunded: 10_000, refunds: { data: [] } },
    }))
    try {
      const refunding = refundPackage(who, id)
      await reached
      // Stripe's word on the first card arrives now, and has to wait for the Refund.
      let answered = false
      const confirmed = refunded(asked[0]!, 10_000).finally(() => (answered = true))
      const deadline = Date.now() + 10_000
      for (;;) {
        const [row] = await harness.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`)
        if (row!.n > 0) break
        assert.equal(answered, false, 'the delivery answered before it queued')
        assert.ok(Date.now() < deadline, 'the delivery never queued')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      // Past the delivery's one deadlock check (./in-flight.ts), as a slow answer
      // from Stripe would be: a cycle closed now is the Refund's to lose.
      const [setting] = await harness.db.execute<{ ms: number }>(
        sql`SELECT setting::int AS ms FROM pg_settings WHERE name = 'deadlock_timeout' AND unit = 'ms'`,
      )
      await new Promise(resolve => setTimeout(resolve, setting!.ms + 200))
      release()
      expect(await refunding, 200)
      assert.equal(await confirmed, 200)
    } finally {
      release()
      stripe.reply('refunds.create', {})
      stripe.reply('paymentIntents.retrieve', undefined)
    }
    for (const intent of asked) assert.equal((await paymentRow(intent)).status, 'refunded', `card ${asked.indexOf(intent) + 1}`)
    assert.equal((await purchase(purchaseId)).status, 'refunded')
    assert.equal((await pkg(id)).active, false)
  })

  test("RFD-63 a dispute another studio's endpoint delivers, or one over a charge never taken here, changes nothing", async () => {
    const who = await member()
    const { id, intent } = await bought(who)
    assert.notEqual(await dispute('created', { id: 'dp_other', intent, status: 'needs_response' }, two), 200)
    assert.equal((await paymentRow(intent)).disputeId, null)
    assert.equal(await dispute('created', { id: 'dp_unknown', intent: 'pi_never_ours', status: 'needs_response' }), 200)
    expect(await book(who, id), 201)
  })

  test('ATN-228 a disputed payment is on the Admin’s bell with its deadline until the studio has answered, and never on an Instructor’s', async () => {
    const who = await member()
    const { intent } = await bought(who)
    const d = { id: `dp_${randomUUID()}`, intent }
    const { id: paymentId } = await paymentRow(intent)
    // The whole list: the scenarios above leave disputes of their own waiting, and a group shows five.
    const itemsOf = async (staff: Staff) =>
      (expect(await call('GET', staff.headers, '/portal/attention?limit_per_group=50'), 200).needs_action.groups as any[])
        .flatMap(g => g.items)
        .filter(i => i.id === `payment_disputed:${paymentId}`)

    assert.equal(await dispute('created', { ...d, status: 'needs_response' }), 200)
    const [item] = await itemsOf(admin)
    assert.equal(item.title, 'Card payment disputed')
    assert.match(item.detail, /^Ada Lovelace · S\$100 · answer in Stripe by \w{3} \d{1,2} \w{3}$/)
    assert.equal(item.href, `/admin/customers/${who.clientId}`)
    assert.deepEqual(await itemsOf(instructor), [])

    assert.equal(await dispute('updated', { ...d, status: 'under_review' }), 200)
    assert.deepEqual(await itemsOf(admin), [])
  })
})
