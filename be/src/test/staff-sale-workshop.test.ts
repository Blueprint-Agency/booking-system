import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import type { StripeFake } from './stripe-fake'

/**
 * A workshop place an admin sells from the member's page, over HTTP. It is a
 * sale and a booking at once, so what is checked is what both leave behind, and
 * that the rules a member's own purchase obeys still hold.
 *
 * Stripe is the in-process fake, and nothing here may call it: the studio took
 * the money itself.
 */
describe('a workshop place staff sell', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const NAME = `ws-staff-sale-${run}`
  const HOUR = 3_600_000
  const DAY = 24 * HOUR

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let fake!: StripeFake
  let finance!: typeof import('../services/finance/list')
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let adminAtTwo!: Staff
  let instructor!: Staff
  let instructorAtTwo!: Staff

  type Reply = { status: number; text: string; body: Record<string, any> }
  type Member = { clientId: string; headers: Record<string, string> }
  type Workshop = { id: string; tierId: string }

  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<Reply> => {
    const res = await harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, text, body: text ? JSON.parse(text) : {} }
  }

  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))

  let days = 30
  /** A one-day workshop with one tier at S$200, on a day and in a room of its own. */
  const workshop = async (
    over: { capacity?: number; price?: string; earlyBird?: string; startsAt?: Date; promotion?: number } = {},
    at: Tenant = one,
    by: Staff = admin,
  ): Promise<Workshop> => {
    const location = await fixtures.insertRow('locations', at.id, { name: `${NAME} hall` })
    const room = await fixtures.insertRow('rooms', at.id, { location_id: location.id, name: 'Room', capacity: 30 })
    const startsAt = over.startsAt ?? new Date(Date.now() + days++ * DAY)
    const live = { starts_at: new Date(Date.now() - DAY).toISOString(), ends_at: new Date(Date.now() + 10 * DAY).toISOString() }
    const made = await call(by.headers, 'POST', '/portal/admin/workshops', {
      name: `${NAME} retreat`,
      location_id: location.id,
      main_instructor_id: (at === one ? instructor : instructorAtTwo).row.id,
      days: [
        {
          ref: 'd',
          room_id: room.id,
          starts_at: startsAt.toISOString(),
          ends_at: new Date(startsAt.getTime() + 2 * HOUR).toISOString(),
          capacity_online: over.capacity ?? 10,
        },
      ],
      tiers: [
        {
          name: 'Shared room',
          day_refs: ['d'],
          regular_price_sgd: over.price ?? '200.00',
          ...(over.earlyBird ? { early_bird_price_sgd: over.earlyBird, early_bird_cutoff_at: live.ends_at } : {}),
        },
      ],
      promotions: over.promotion ? [{ label: 'Opening', kind: 'percent', percent_off: over.promotion, ...live }] : [],
    })
    assert.equal(made.status, 201, made.text)
    const detail = await call(by.headers, 'GET', `/portal/admin/workshops/${made.body.id}`)
    return { id: made.body.id, tierId: detail.body.tiers[0].id }
  }

  const sell = (clientId: string, w: Workshop, over: Record<string, unknown> = {}, by: Staff = admin) =>
    call(by.headers, 'POST', `/portal/admin/clients/${clientId}/workshop-bookings`, {
      request_id: randomUUID(),
      workshop_id: w.id,
      workshop_tier_id: w.tierId,
      price_sgd: '200.00',
      total_sgd: over.price_sgd ?? '200.00',
      payment_method: 'card',
      processed_by: 'customer',
      ...over,
    })
  const GIFT = { price_sgd: '0', payment_method: 'gift', note: 'Prize winner' }
  const sold = async (reply: Promise<Reply>): Promise<string> => {
    const { status, text, body } = await reply
    assert.equal(status, 201, text)
    return body.booking_id
  }
  const refused = async (reply: Promise<Reply>, status: number, error: string): Promise<Reply> => {
    const res = await reply
    assert.deepEqual([res.status, res.body.error], [status, error], res.text)
    return res
  }

  const placesOf = (clientId: string) =>
    harness.db
      .select()
      .from(schema.bookings)
      .where(and(eq(schema.bookings.clientId, clientId), eq(schema.bookings.kind, 'workshop')))
  const salesOf = (clientId: string) =>
    harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, clientId))
  const paymentsOf = (clientId: string) =>
    harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientId, clientId))
  const receiptsOf = (clientId: string) =>
    harness.db.select().from(schema.receipts).where(eq(schema.receipts.clientId, clientId))
  const mailTo = async (clientId: string, slug: string) =>
    (await harness.db.select().from(schema.emailLog).where(eq(schema.emailLog.recipientUserId, clientId))).filter(
      m => m.templateSlug === slug,
    )
  const nothingSold = async (clientId: string) => {
    assert.deepEqual(await placesOf(clientId), [])
    assert.deepEqual(await salesOf(clientId), [], 'a refused sale records nothing')
    assert.deepEqual(await paymentsOf(clientId), [])
  }
  const profileOf = async (clientId: string) => (await call(admin.headers, 'GET', `/portal/admin/clients/${clientId}`)).body
  const refund = (clientId: string, bookingId: string) =>
    call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/workshop-bookings/${bookingId}/refund`, { reason: 'Wrong customer' })

  /** How their one cancelled place reads: to them in the member app, and to staff on their page. */
  const cancelledLines = async (who: Member) => {
    const theirs = await call(who.headers, 'GET', '/me/workshop-bookings')
    const staffs = await profileOf(who.clientId)
    return [theirs.body.workshop_bookings[0].outcome_line, staffs.cancelled_bookings[0].outcome_line]
  }

  const books = (methods?: Array<'card' | 'paynow' | 'gift'>) => finance.getFinance(one.id, methods ? { methods } : {})
  const ticket = async (id: string, methods?: Array<'card' | 'paynow' | 'gift'>) =>
    (await books(methods)).rows.find(r => r.id === id && r.kind === 'workshop_ticket')

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    finance = inTenantContext(await import('../services/finance/list'))
    fixtures = memberFixtures(harness, schema, `${NAME}.test`)
    fake = (await import('./stripe-fake')).installStripeFake()
    one = harness.tenants.one
    two = harness.tenants.two
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    adminAtTwo = await fixtures.staffAt(two, fixtures.at('admin-two'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
    instructorAtTwo = await fixtures.staffAt(two, fixtures.at('instructor-two'), 'instructor')
    for (const [tenant, who] of [[one, instructor], [two, instructorAtTwo]] as const) {
      await harness.db
        .insert(schema.instructors)
        .values({ tenantId: tenant.id, staffUserId: who.row.id })
        .onConflictDoNothing()
    }
  })

  after(async () => {
    if (!harness) return
    try {
      assert.deepEqual(fake.calls, [], 'a place staff sold reached Stripe')
    } finally {
      fake.restore()
      const ours = await harness.db.execute<{ id: string }>(
        sql`SELECT id FROM promotions WHERE parent_id IN (SELECT id FROM workshops WHERE name LIKE ${`${NAME}%`})`,
      )
      await fixtures.cleanup()
      if (ours.length) await harness.db.delete(schema.promotions).where(inArray(schema.promotions.id, ours.map(p => p.id)))
      await harness.close()
    }
  })

  test('WSP-79 a place sold by card or PayNow is booked at once as a settled sale: Purchase, payment, Receipt, email, attendee and Finance line', async () => {
    const w = await workshop()
    for (const [method, label] of [
      ['card', 'Card'],
      ['paynow', 'PayNow'],
    ] as const) {
      const { clientId } = await member()
      const id = await sold(sell(clientId, w, { payment_method: method }))

      const [place, ...others] = await placesOf(clientId)
      assert.deepEqual(others, [])
      assert.deepEqual(
        [place!.id, place!.state, place!.workshopTierId, place!.amountPaidSgd, place!.listPriceSgd],
        [id, 'confirmed', w.tierId, '200.00', '200.00'],
      )
      const [sale, ...more] = await salesOf(clientId)
      assert.deepEqual(more, [])
      assert.deepEqual(
        [sale!.id, sale!.kind, sale!.status, sale!.totalSgd, sale!.amountPaidSgd],
        [place!.purchaseId, 'workshop', 'paid', '200.00', '200.00'],
      )
      const payments = await paymentsOf(clientId)
      assert.deepEqual(
        payments.map(p => [p.provider, p.method, p.status, p.amountSgd, p.providerAccountId, p.bookingId]),
        [['manual', method, 'succeeded', '200.00', null, id]],
      )
      const [receipt] = await receiptsOf(clientId)
      assert.equal(receipt!.totalSgd, '200.00')
      assert.deepEqual((receipt!.payments as any[]).map(p => [p.method, p.amountSgd]), [[method, '200.00']])
      assert.equal((await mailTo(clientId, 'workshop_purchase_confirmed')).length, 1)

      const line = await ticket(id, [method])
      assert.ok(line, 'the Method filter finds it')
      assert.deepEqual([line.method_label, line.paid_sgd, line.complimentary], [label, 200, false])

      const who = await call(admin.headers, 'GET', `/portal/admin/workshops/${w.id}/attendees`)
      const attendee = who.body.attendees.find((a: any) => a.client.id === clientId)
      assert.deepEqual([attendee.payment, attendee.has_place, attendee.ticket], ['paid', true, 'Shared room'])
      const shown = (await profileOf(clientId)).workshop_purchases[0]
      assert.deepEqual([shown.booking_id, shown.refundable, shown.refund_by_hand, shown.gift], [id, true, true, false])

      const [audit] = await harness.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.targetId, id), eq(schema.auditLog.action, 'workshop_place_added')))
      assert.equal(audit!.actorStaffId, admin.row.id)
    }
  })

  test('WSP-80 the price in force needs no note and is named on the Receipt; any other does, and is never a negative discount', async () => {
    const early = await workshop({ earlyBird: '150.00' })
    const promoted = await workshop({ promotion: 10 })
    const discounts = async (clientId: string) => {
      const [line] = (await receiptsOf(clientId))[0]!.lines as any[]
      return [line.listPriceSgd, line.amountSgd, line.discounts.map((d: any) => [d.source, d.amountSgd])]
    }

    const first = (await member()).clientId
    const stale = await refused(sell(first, early), 400, 'reason_required')
    assert.match(stale.body.message, /S\$150\.00 now/, 'it says what the price is')
    await nothingSold(first)
    await sold(sell(first, early, { price_sgd: '150' }))
    assert.deepEqual(await discounts(first), ['200.00', '150.00', [['early_bird', '50.00']]])

    const second = (await member()).clientId
    const id = await sold(sell(second, promoted, { price_sgd: '180' }))
    assert.deepEqual(await discounts(second), ['200.00', '180.00', [['promotion', '20.00']]])
    assert.ok((await placesOf(second))[0]!.appliedPromotionId)
    assert.equal((await ticket(id))!.discount_sgd, 20)

    const cheaper = (await member()).clientId
    await sold(sell(cheaper, promoted, { price_sgd: '100', note: 'Helped set up' }))
    assert.deepEqual(await discounts(cheaper), ['200.00', '100.00', [['promotion', '20.00'], ['staff', '80.00']]])

    // Between the two, the Promotion is not what set it.
    const between = (await member()).clientId
    await sold(sell(between, promoted, { price_sgd: '190', note: 'Agreed' }))
    assert.deepEqual(await discounts(between), ['200.00', '190.00', [['staff', '10.00']]])
    assert.equal((await placesOf(between))[0]!.appliedPromotionId, null)

    const dearer = (await member()).clientId
    const more = await sold(sell(dearer, promoted, { price_sgd: '250', note: 'With a mat' }))
    assert.deepEqual(await discounts(dearer), ['250.00', '250.00', []])
    assert.equal((await ticket(more))!.discount_sgd, 0)

    const wrong = (await member()).clientId
    await refused(sell(wrong, early, { price_sgd: '150', total_sgd: '149' }), 409, 'conflict')
    await nothingSold(wrong)
  })

  test('WSP-81 a place given as a gift is a S$0 sale with a note, marked Gift and counted in no total', async () => {
    const w = await workshop()
    const { clientId } = await member()
    await refused(sell(clientId, w, { ...GIFT, note: '' }), 400, 'reason_required')
    await refused(sell(clientId, w, { ...GIFT, price_sgd: '10' }), 400, 'invalid_price')
    await refused(sell(clientId, w, { price_sgd: '0', note: 'Free' }), 400, 'invalid_price')
    await nothingSold(clientId)

    const before = (await books()).totals
    const id = await sold(sell(clientId, w, GIFT))
    assert.deepEqual((await books()).totals, before, 'a gift moved a Finance total')

    const [place] = await placesOf(clientId)
    assert.deepEqual([place!.amountPaidSgd, place!.listPriceSgd, place!.state], ['0.00', '200.00', 'confirmed'])
    assert.deepEqual(await paymentsOf(clientId), [], 'nothing was paid')
    const [receipt] = await receiptsOf(clientId)
    assert.deepEqual([receipt!.subtotalSgd, receipt!.discountSgd, receipt!.totalSgd], ['200.00', '200.00', '0.00'])
    assert.equal((await mailTo(clientId, 'workshop_purchase_confirmed')).length, 1)
    const line = await ticket(id, ['gift'])
    assert.ok(line, 'the Method filter finds it')
    assert.deepEqual([line.method_label, line.complimentary, line.discount_sgd], ['Gift', true, null])
  })

  test('WSP-82 the same request sent twice, one after the other or at once, is one place; changed, it is refused, saying what was added', async () => {
    const w = await workshop()
    for (const how of [{}, GIFT]) {
      const { clientId } = await member()
      const request_id = randomUUID()
      const send = () => sold(sell(clientId, w, { ...how, request_id }))
      const ids = [...(await Promise.all([send(), send()])), await send()]
      assert.equal(new Set(ids).size, 1)
      assert.equal((await placesOf(clientId)).length, 1)
      assert.equal((await salesOf(clientId)).length, 1)
      assert.equal((await receiptsOf(clientId)).length, 1)
      assert.equal((await mailTo(clientId, 'workshop_purchase_confirmed')).length, 1)
      // Going on over a warning is the same request still.
      assert.equal(await sold(sell(clientId, w, { ...how, request_id, allow_clash: true })), ids[0])

      const changed = await refused(
        sell(clientId, w, { ...how, request_id, note: 'Another reason' }),
        409,
        'conflict',
      )
      assert.match(changed.body.message, /already added/)
      await refused(sell((await member()).clientId, w, { ...how, request_id }), 409, 'conflict')
    }
  })

  test('WSP-83 the last place is sold once, whoever is after it: two sales by staff, or staff and a member registering', async () => {
    const both = await workshop({ capacity: 1 })
    const [a, b] = [await member(), await member()]
    const raced = await Promise.all([sell(a.clientId, both), sell(b.clientId, both, GIFT)])
    assert.deepEqual(raced.map(r => r.status).sort(), [201, 409], raced.map(r => r.text).join())
    assert.equal(raced.find(r => r.status === 409)!.body.error, 'workshop_full')
    await nothingSold(raced[0]!.status === 409 ? a.clientId : b.clientId)

    // A free tier, so the member's own path books at once too.
    const free = await workshop({ capacity: 1, price: '0.00' })
    const [c, d] = [await member(), await member()]
    const { billed } = await import('./billing-details-fixture')
    const body = await billed(harness.app, c.headers, { workshop_id: free.id, workshop_tier_id: free.tierId })
    const mixed = await Promise.all([
      call(c.headers, 'POST', '/me/checkout/workshop', body),
      sell(d.clientId, free, GIFT),
    ])
    assert.deepEqual(mixed.map(r => r.status).sort(), [201, 409], mixed.map(r => r.text).join())
    assert.equal([...(await placesOf(c.clientId)), ...(await placesOf(d.clientId))].length, 1)
  })

  test('WSP-84 the rules of a member’s own purchase hold: on sale, its own tier, room, one place each, this studio’s, by its admin, to a member not blocked', async () => {
    const w = await workshop({ capacity: 1 })
    const other = await workshop()
    const { clientId } = await member()
    await refused(sell(clientId, { id: w.id, tierId: other.tierId }), 404, 'workshop_tier_not_found')
    await refused(sell(clientId, { id: randomUUID(), tierId: w.tierId }), 404, 'workshop_not_found')

    const elsewhere = await workshop({}, two, adminAtTwo)
    await refused(sell(clientId, elsewhere), 404, 'workshop_not_found')
    await refused(sell(clientId, w, {}, adminAtTwo), 404, 'client_not_found')
    assert.equal((await sell(clientId, w, {}, instructor)).status, 403)

    const cancelled = await workshop()
    assert.equal((await call(admin.headers, 'POST', `/portal/admin/workshops/${cancelled.id}/cancel`)).status, 200)
    await refused(sell(clientId, cancelled), 400, 'workshop_not_active')
    await nothingSold(clientId)

    await sold(sell(clientId, w))
    await refused(sell(clientId, w), 409, 'already_booked')
    const late = (await member()).clientId
    await refused(sell(late, w), 409, 'workshop_full')
    await harness.db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, late))
    await refused(sell(late, other), 409, 'client_blocked')
    await nothingSold(late)
  })

  test('WSP-89 a place on an ended workshop is sold as any other, with its one charge and Receipt and no confirmation email; a member still cannot buy it', async () => {
    const ended = await workshop({ startsAt: new Date(Date.now() - 3 * DAY), capacity: 2 })

    const own = await member()
    const { billed } = await import('./billing-details-fixture')
    const asked = await billed(harness.app, own.headers, { workshop_id: ended.id, workshop_tier_id: ended.tierId })
    const refusedCheckout = await call(own.headers, 'POST', '/me/checkout/workshop', asked)
    assert.equal(refusedCheckout.body.error, 'workshop_ended', refusedCheckout.text)
    await nothingSold(own.clientId)

    const paid = (await member()).clientId
    await sold(sell(paid, ended))
    const gifted = (await member()).clientId
    await sold(sell(gifted, ended, GIFT))
    for (const clientId of [paid, gifted]) {
      assert.equal((await placesOf(clientId)).length, 1)
      assert.equal((await salesOf(clientId)).length, 1)
      assert.equal((await receiptsOf(clientId)).length, 1)
      assert.deepEqual(await mailTo(clientId, 'workshop_purchase_confirmed'), [])
    }
    assert.equal((await paymentsOf(paid)).length, 1)
    // Room is judged as for any sale.
    await refused(sell((await member()).clientId, ended), 409, 'workshop_full')

    const toCome = (await member()).clientId
    await sold(sell(toCome, await workshop()))
    assert.equal((await mailTo(toCome, 'workshop_purchase_confirmed')).length, 1, 'one still to come is confirmed')
  })

  test('WSP-85 a place that overlaps another booking is warned of, and sold once staff say so; a Booking ban does not stop the studio', async () => {
    const startsAt = new Date(Date.now() + 200 * DAY)
    const [first, second] = [await workshop({ startsAt }), await workshop({ startsAt: new Date(startsAt.getTime() + HOUR) })]
    const { clientId } = await member()
    const banned = await call(admin.headers, 'PUT', `/portal/admin/clients/${clientId}/booking-ban`, { days: 7 })
    assert.ok(banned.status < 300, banned.text)
    await sold(sell(clientId, first))

    const request_id = randomUUID()
    const warned = await refused(sell(clientId, second, { request_id }), 409, 'time_clash')
    assert.equal(warned.body.clash.kind, 'workshop')
    assert.equal((await placesOf(clientId)).length, 1)
    assert.equal((await salesOf(clientId)).length, 1, 'a warning records nothing')
    const id = await sold(sell(clientId, second, { request_id, allow_clash: true }))
    assert.equal((await placesOf(clientId)).length, 2)
    const audits = await harness.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, id))
    assert.ok(audits.some(a => (a.payload as any).detail?.allow_clash === true), 'going on is on the audit trail')
  })

  test('RFD-91 refunding a place staff sold is recorded by hand: the place goes, the Receipt is stamped, money goes out in Finance, and the member is told once', async () => {
    const w = await workshop({ capacity: 1 })
    const who = await member()
    const { clientId } = who
    const id = await sold(sell(clientId, w, { payment_method: 'paynow' }))
    const done = await refund(clientId, id)
    assert.equal(done.status, 200, done.text)
    assert.deepEqual([done.body.complete, done.body.by_hand], [true, true])

    const [place] = await placesOf(clientId)
    assert.deepEqual([place!.state, place!.refundOutcome], ['cancelled', 'stripe_refunded'])
    assert.equal((await salesOf(clientId))[0]!.status, 'refunded')
    assert.ok((await receiptsOf(clientId))[0]!.refundedAt)
    assert.equal((await ticket(id))!.refunded, true)
    const [payment] = await paymentsOf(clientId)
    const back = (await books(['paynow'])).rows.find(r => r.kind === 'refund' && r.id === payment!.id)
    assert.equal(back!.paid_sgd, -200)
    assert.equal((await mailTo(clientId, 'purchase_refunded')).length, 1)
    await refused(refund(clientId, id), 409, 'already_refunded')
    assert.deepEqual(await cancelledLines(who), ['Refunded by the studio', 'Refunded by the studio'], 'no card was paid')
    // The place is free to sell again.
    await sold(sell((await member()).clientId, w))
  })

  test('RFD-92 a place given free is taken back by the same Refund, once, with no money and no word of one', async () => {
    const w = await workshop()
    const who = await member()
    const { clientId } = who
    const id = await sold(sell(clientId, w, GIFT))
    const shown = (await profileOf(clientId)).workshop_purchases[0]
    assert.deepEqual([shown.gift, shown.refundable, shown.refund_amount_sgd], [true, true, '0.00'])

    const refundRows = async () => (await finance.getFinance(one.id, { types: ['refund'] })).rows.length
    const before = await refundRows()
    const raced = await Promise.all([refund(clientId, id), refund(clientId, id)])
    assert.deepEqual(raced.map(r => r.status).sort(), [200, 409], raced.map(r => r.text).join())
    assert.equal((await placesOf(clientId))[0]!.state, 'cancelled')
    assert.ok((await receiptsOf(clientId))[0]!.refundedAt)
    assert.equal(await refundRows(), before, 'no money went out')
    const line = await ticket(id)
    assert.deepEqual([line!.refunded, line!.complimentary], [true, true])

    const told = await mailTo(clientId, 'purchase_refunded')
    assert.equal(told.length, 1)
    assert.match(told[0]!.bodyRendered, /has taken back this free workshop place/)
    assert.doesNotMatch(told[0]!.bodyRendered, /refunded|free package/i)
    const free = 'Cancelled by the studio · the place was free'
    assert.deepEqual(await cancelledLines(who), [free, free])
  })

  test('RFD-93 cancelling the workshop leaves a place staff sold to be refunded by hand, and a free one with nothing to refund', async () => {
    const w = await workshop()
    const [paid, free] = [(await member()).clientId, (await member()).clientId]
    const id = await sold(sell(paid, w))
    await sold(sell(free, w, GIFT))
    assert.equal((await call(admin.headers, 'POST', `/portal/admin/workshops/${w.id}/cancel`)).status, 200)

    const { listUnrefundedWorkshopPlaces } = inTenantContext(await import('../services/billing/refunds'))
    const waiting = async () =>
      (await listUnrefundedWorkshopPlaces(one.id)).filter(p => p.workshopId === w.id).map(p => [p.clientId, p.amountSgd])
    assert.deepEqual(await waiting(), [[paid, '200.00']])
    assert.deepEqual((await profileOf(free)).workshop_purchases, [])

    const done = await refund(paid, id)
    assert.equal(done.status, 200, done.text)
    assert.equal(done.body.by_hand, true)
    assert.deepEqual(await waiting(), [])
  })

  test('FIN-114 a place given free stays out of the totals after its member is permanently deleted', async () => {
    const w = await workshop()
    const { clientId } = await member()
    await sold(sell(clientId, w, GIFT))
    const [sale] = await salesOf(clientId)
    const before = (await books()).totals
    const gone = await call(admin.headers, 'DELETE', `/portal/admin/clients/${clientId}/permanently`)
    assert.equal(gone.status, 200, gone.text)
    assert.deepEqual((await books()).totals, before)
    const line = await ticket(sale!.id, ['gift'])
    assert.equal(line!.complimentary, true)
    await harness.db.delete(schema.receipts).where(eq(schema.receipts.purchaseId, sale!.id))
    await harness.db.delete(schema.purchases).where(eq(schema.purchases.id, sale!.id))
  })

  test('WSP-86 the price list says which workshops the customer already holds a place in, and the days each tier covers', async () => {
    const startsAt = new Date(Date.now() + 300 * DAY)
    const w = await workshop({ startsAt })
    const { clientId } = await member()
    const listed = async (who?: string) => {
      const res = await call(
        admin.headers,
        'GET',
        `/portal/admin/workshops/price-list?page_size=100${who ? `&client_id=${who}` : ''}`,
      )
      return res.body.workshops.find((x: any) => x.id === w.id)
    }
    assert.equal((await listed(clientId)).already_booked, false)
    const id = await sold(sell(clientId, w))
    const shown = await listed(clientId)
    assert.equal(shown.already_booked, true)
    assert.deepEqual(
      [shown.tiers[0].starts_at, shown.tiers[0].ends_at, shown.tiers[0].days_count],
      [startsAt.toISOString(), new Date(startsAt.getTime() + 2 * HOUR).toISOString(), 1],
    )
    assert.equal((await listed()).already_booked, false)
    assert.equal((await refund(clientId, id)).status, 200)
    assert.equal((await listed(clientId)).already_booked, false)
  })

  test('TEN-163 a studio copied from its archive keeps the places staff sold: who paid how, which were free, and the Refund of each', async () => {
    const transfer = await import('../services/tenants/transfer')
    const studio = async (name: string) => {
      const [row] = await harness.db
        .insert(schema.tenants)
        .values({ slug: `${NAME}-${name}`, name, timezone: 'Asia/Singapore', status: 'active' })
        .returning({ id: schema.tenants.id })
      return row!.id
    }
    const source = await studio('source')
    const copy = await studio('copy')
    const insert = async (table: string, values: Record<string, unknown>) =>
      (await fixtures.insertRow(table, source, values)) as { id: string }
    const staff = await insert('staff_users', { email: fixtures.at('seller'), name: 'Seller', role: 'admin', status: 'active' })
    const location = await insert('locations', { name: 'Hall' })
    const w = await insert('workshops', { name: 'Copied retreat', location_id: location.id, created_by_staff_id: staff.id })
    const starts = new Date(Date.now() + 20 * DAY)
    const day = await insert('workshop_days', {
      workshop_id: w.id, ord: 1, starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + HOUR).toISOString(),
      base_price_sgd: '0', capacity_online: 5,
    })
    const tier = await insert('workshop_tiers', { workshop_id: w.id, name: 'Full', regular_price_sgd: '80.00', ord: 1 })
    await fixtures.insertRow('workshop_tier_days', source, { workshop_tier_id: tier.id, workshop_day_id: day.id })
    const { sellWorkshopPlaceByStaff } = inTenantContext(await import('../services/workshops/staff-sale'))
    const { issueWorkshopRefund } = inTenantContext(await import('../services/billing/refunds'))
    for (const [n, how] of [
      { method: 'paynow' as const, priceSgd: '80.00' },
      { method: 'gift' as const, priceSgd: '0.00', note: 'Prize' },
    ].entries()) {
      const buyer = await insert('clients', { email: fixtures.at(`copied-${n}`), name: `Copied ${n}`, phone: '+6580000000' })
      await sellWorkshopPlaceByStaff(source, {
        requestId: randomUUID(), clientId: buyer.id, workshopId: w.id, workshopTierId: tier.id,
        totalSgd: how.priceSgd, processedBy: 'customer', actedByStaffId: staff.id, ...how,
      })
    }

    await transfer.importTenant(copy, await transfer.exportTenant(source))
    const read = async () =>
      (await finance.getFinance(copy, {})).rows
        .filter(r => r.kind === 'workshop_ticket')
        .map(r => [r.method_label, r.paid_sgd, r.complimentary, r.refunded])
        .sort()
    assert.deepEqual(await read(), [['Gift', 0, true, false], ['PayNow', 80, false, false]])

    const [seller] = await harness.db.select().from(schema.staffUsers).where(eq(schema.staffUsers.tenantId, copy))
    for (const place of await harness.db.select().from(schema.bookings).where(eq(schema.bookings.tenantId, copy))) {
      const back = await issueWorkshopRefund({
        tenantId: copy, clientId: place.clientId!, bookingId: place.id, reason: 'Mistake', actorStaffId: seller!.id,
      })
      assert.equal(back.complete, true)
    }
    assert.deepEqual(await read(), [['Gift', 0, true, true], ['PayNow', 80, false, true]])
    const standing = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.tenantId, source))
    assert.deepEqual(standing.map(b => b.state), ['confirmed', 'confirmed'], 'the source is untouched')
  })
})
