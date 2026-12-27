import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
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
  /** Book a class of its own, three days out or later, on this package. */
  const book = async (who: Member, packageId: string) => {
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
    return call('POST', who.headers, '/me/bookings/class', { class_id: row.id, client_package_id: packageId })
  }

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
    await fixtures.insertRow('instructors', one.id, { staff_user_id: coach.row.id })
    const location = await fixtures.insertRow('locations', one.id, { name: `Gaps premises ${run}` })
    const room = await fixtures.insertRow('rooms', one.id, { location_id: location.id, name: `Gaps room ${run}` })
    place = { locationId: location.id as string, roomId: room.id as string }
    const [entity] = await harness.db.select().from(schema.entities).where(eq(schema.entities.tenantId, one.id)).limit(1)
    classTypeId = (await fixtures.insertRow('class_types', one.id, { name: `Gaps type ${run}`, entity_id: entity!.id })).id as string
    bundleId = (await fixtures.insertRow('class_packages', one.id, { name: `Gaps bundle ${run}`, entity_id: entity!.id })).id as string
  })

  after(async () => {
    stripe?.restore()
    if (!harness) return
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
    const itemsOf = async (staff: Staff) =>
      (expect(await call('GET', staff.headers, '/portal/attention'), 200).needs_action.groups as any[])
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
