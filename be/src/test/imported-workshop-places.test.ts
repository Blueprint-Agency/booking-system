import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import { ownAccountId, type StripeFake } from './stripe-fake'

/**
 * A workshop place brought over from a studio's old system carries what was
 * paid for it and no Purchase: the studio took that money itself. Its Workshop
 * cancelled, the member is owed it like anyone else, and the admin gives it
 * back by hand and marks it refunded.
 *
 * Over HTTP, as staff see it and press it, with Stripe the in-process fake.
 */
describe('imported workshop places', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  const KIND = 'workshop_cancelled_unrefunded'
  const SOLD_AT = new Date(Date.now() - 60 * DAY)

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let finance!: typeof import('../services/finance/ledger')
  let cancelWorkshop!: typeof import('../services/workshops/cancel').cancelWorkshop
  let stripe!: StripeFake
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let instructor!: Staff
  let theirAdmin!: Staff
  let locationId!: string

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>
  type Workshop = { id: string; name: string; tierId: string }

  let made = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++made}`))

  const workshop = async (): Promise<Workshop> => {
    const name = `Imported Intensive ${run}-${++made}`
    const row = await fixtures.insertRow('workshops', one.id, {
      name,
      location_id: locationId,
      lifecycle: 'active',
      created_by_staff_id: admin.row.id,
    })
    const startsAt = Date.now() + 30 * DAY
    await fixtures.insertRow('workshop_days', one.id, {
      workshop_id: row.id,
      ord: 1,
      starts_at: new Date(startsAt).toISOString(),
      ends_at: new Date(startsAt + HOUR).toISOString(),
    })
    const tier = await fixtures.insertRow('workshop_tiers', one.id, { workshop_id: row.id, name: 'Twin', regular_price_sgd: '2000.00', ord: 1 })
    return { id: row.id as string, name, tierId: tier.id as string }
  }

  /** A place as the import writes one: what was paid, and no Purchase. */
  const place = async (w: Workshop, who: Member, paid: string, over: Record<string, unknown> = {}) =>
    (
      await fixtures.insertRow('bookings', one.id, {
        client_id: who.clientId,
        kind: 'workshop',
        class_id: null,
        workshop_id: w.id,
        workshop_tier_id: w.tierId,
        list_price_sgd: '2000.00',
        amount_paid_sgd: paid,
        state: 'confirmed',
        check_in_state: 'pending',
        refund_outcome: 'n_a',
        booked_at: SOLD_AT.toISOString(),
        ...over,
      })
    ).id as string

  /** A place sold here for S$120, by one card payment. */
  const soldPlace = async (w: Workshop, who: Member) => {
    const { id: purchaseId } = await fixtures.insertRow('purchases', one.id, {
      client_id: who.clientId,
      kind: 'workshop',
      total_sgd: '120.00',
      amount_paid_sgd: '120.00',
      status: 'paid',
      settled_at: SOLD_AT.toISOString(),
    })
    await fixtures.insertRow('stripe_payments', one.id, {
      payment_intent_id: `pi_${randomUUID()}`,
      purchase_id: purchaseId,
      amount_sgd: '120.00',
      kind: 'workshop',
      client_id: who.clientId,
      status: 'succeeded',
      provider: 'stripe',
      provider_account_id: ownAccountId(one),
    })
    return { purchaseId: purchaseId as string, bookingId: await place(w, who, '120.00', { purchase_id: purchaseId }) }
  }

  const cancel = (w: Workshop) => cancelWorkshop(one.id, w.id, admin.row.id, 'admin')

  async function call(method: string, headers: Record<string, string>, path: string, body?: unknown) {
    const res = await harness.app.request(`/api/v1/portal${path}`, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, text, body: (text ? JSON.parse(text) : {}) as Record<string, any> }
  }
  const read = async (path: string, by = admin) => {
    const res = await call('GET', by.headers, path)
    assert.equal(res.status, 200, res.text)
    return res.body
  }
  const refund = (who: Member, bookingId: string, by = admin) =>
    call('POST', by.headers, `/admin/clients/${who.clientId}/workshop-bookings/${bookingId}/refund`, { reason: 'Workshop called off' })

  /* ── the three places staff are told ────────────────────────────────── */

  const inFinance = async (w: Workshop, by = admin) =>
    (await read('/admin/finance/attention', by)).cancelled_workshops.workshops.find((x: any) => x.workshop_id === w.id)
  /** The bell's rows about this Workshop: the row itself, or the lines it opens on. */
  const inBell = async (w: Workshop, by = admin): Promise<Record<string, any>[]> =>
    ((await read('/attention', by)).needs_action.groups as { items: Record<string, any>[] }[])
      .flatMap(g => g.items)
      .filter(i => i.kind === KIND && i.title.endsWith(w.name))
  const lines = async (w: Workshop) => (await read(`/attention/lines?kind=${KIND}&subject=${w.id}`)).items as Record<string, any>[]
  const onProfile = async (who: Member, bookingId: string) =>
    (await read(`/admin/clients/${who.clientId}`)).workshop_purchases.find((x: any) => x.booking_id === bookingId)

  /** Finance's rows about this Workshop in a window: `[kind, S$, refunded]`. */
  const moneyOf = async (w: Workshop, from: number, to: number) => {
    const { rows } = await finance.getLedger(one.id, { from: new Date(from), to: new Date(to), q: w.name })
    return rows.map(r => [r.kind, r.paid_sgd, r.refunded])
  }
  const monthSold = (w: Workshop) => moneyOf(w, SOLD_AT.getTime() - DAY, SOLD_AT.getTime() + DAY)
  const today = (w: Workshop) => moneyOf(w, Date.now() - HOUR, Date.now() + HOUR)

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    finance = inTenantContext(await import('../services/finance/ledger'))
    cancelWorkshop = inTenantContext(await import('../services/workshops/cancel')).cancelWorkshop
    fixtures = memberFixtures(harness, schema, `imported-places-${run}.test`)
    one = harness.tenants.one
    two = harness.tenants.two
    stripe = (await import('./stripe-fake')).installStripeFake()
    stripe.ownAccount(one)
    stripe.reply('refunds.create', {})
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
    theirAdmin = await fixtures.staffAt(two, fixtures.at('their-admin'), 'admin')
    locationId = (await fixtures.insertRow('locations', one.id, { name: `Imported premises ${run}` })).id as string
  })

  after(async () => {
    stripe?.restore()
    if (!harness) return
    // Marking a place refunded links it to a Purchase made since, which the cleanup cannot order.
    await harness.db.execute(sql`
      UPDATE bookings SET purchase_id = NULL
      WHERE client_id IN (SELECT id FROM clients WHERE email LIKE ${`%@imported-places-${run}.test`})`)
    await fixtures.cleanup()
    await harness.close()
  })

  test('RFD-85 a cancelled workshop’s imported paid places are in Finance, the bell and the member’s page, by hand; a free one is in none, one sold here reads as before, and another studio sees nothing', async () => {
    const w = await workshop()
    const [ann, bea, zoe, sue] = [await member(), await member(), await member(), await member()]
    const anns = await place(w, ann, '2000.00')
    const beas = await place(w, bea, '1950.50')
    const free = await place(w, zoe, '0.00')
    const sold = await soldPlace(w, sue)

    assert.equal(await inFinance(w), undefined, 'a workshop still running owes nobody')
    assert.deepEqual(await inBell(w), [])
    await cancel(w)

    const found = await inFinance(w)
    assert.equal(found.amount_sgd, 4070.5)
    const byClient = (id: string) => found.places.find((p: any) => p.client_id === id)
    assert.equal(found.places.length, 3)
    assert.deepEqual(byClient(ann.clientId), {
      client_id: ann.clientId,
      client_name: 'Ada Lovelace',
      purchase_id: null,
      amount_sgd: 2000,
      booking_id: anns,
      by_hand: true,
    })
    assert.equal(byClient(bea.clientId).amount_sgd, 1950.5)
    assert.deepEqual(byClient(sue.clientId), {
      client_id: sue.clientId,
      client_name: 'Ada Lovelace',
      purchase_id: sold.purchaseId,
      amount_sgd: 120,
    })

    const [row, ...more] = await inBell(w)
    assert.deepEqual(more, [])
    assert.equal(row!.detail, '3 places · S$4070.50')
    const opened = await lines(w)
    assert.deepEqual(opened.map(l => l.id).sort(), [anns, beas, sold.bookingId].map(id => `${KIND}:${id}`).sort())
    const line = (id: string) => opened.find(l => l.id === `${KIND}:${id}`)!
    assert.equal(line(anns).detail, 'S$2000 · give back by hand')
    assert.equal(line(anns).href, `/admin/customers/${ann.clientId}?booking=${anns}`)
    assert.equal(line(sold.bookingId).detail, 'S$120')
    assert.equal(line(sold.bookingId).href, `/admin/customers/${sue.clientId}?purchase=${sold.purchaseId}`)

    const card = await onProfile(ann, anns)
    assert.deepEqual(
      [card.cancelled, card.refundable, card.paid_elsewhere, card.refund_by_hand, card.refund_amount_sgd, card.refund_payment_count],
      [true, true, true, true, '2000.00', 0],
    )
    const soldCard = await onProfile(sue, sold.bookingId)
    assert.deepEqual([soldCard.refundable, soldCard.paid_elsewhere, soldCard.refund_by_hand], [true, false, false])
    assert.equal(await onProfile(zoe, free), undefined)
    const refused = await refund(zoe, free)
    assert.deepEqual([refused.status, refused.body.error], [400, 'purchase_not_refundable'])

    // One sold here still goes back through Stripe, and waits for it to confirm.
    const asked = stripe.callsTo('refunds.create').length
    const native = await refund(sue, sold.bookingId)
    assert.deepEqual([native.status, native.body.by_hand], [200, false])
    assert.equal(stripe.callsTo('refunds.create').length, asked + 1)
    assert.equal((await inFinance(w)).places.length, 2)
    assert.equal((await inBell(w))[0]!.detail, '2 places · S$3950.50 · give back by hand')

    assert.equal(await inFinance(w, theirAdmin), undefined)
    assert.deepEqual(await inBell(w, theirAdmin), [])
    assert.equal((await refund(ann, anns, theirAdmin)).status, 404)
    assert.equal((await onProfile(ann, anns)).refundable, true)
  })

  test('RFD-86 marking an imported place refunded takes it off every list, and Finance keeps the one sale in its month and gains one Refund today, however often it is pressed', async () => {
    const w = await workshop()
    const who = await member()
    const id = await place(w, who, '2000.00')
    const before = await monthSold(w)
    assert.deepEqual(before, [['workshop_ticket', 2000, false]])
    await cancel(w)
    const [alone] = await inBell(w)
    assert.equal(alone!.detail, 'Ada Lovelace · S$2000 · give back by hand')

    assert.equal((await refund(who, id, instructor)).status, 403)
    const asked = stripe.callsTo('refunds.create').length
    const pressed = await Promise.all([refund(who, id), refund(who, id)])
    assert.deepEqual(pressed.map(r => r.status).sort(), [200, 409], pressed.map(r => r.text).join(' '))
    const done = pressed.find(r => r.status === 200)!.body
    assert.deepEqual([done.complete, done.by_hand], [true, true])
    assert.equal(pressed.find(r => r.status === 409)!.body.error, 'already_refunded')
    const again = await refund(who, id)
    assert.deepEqual([again.status, again.body.error], [409, 'already_refunded'])
    assert.equal(stripe.callsTo('refunds.create').length, asked, 'Stripe never held this money')

    assert.equal(await inFinance(w), undefined)
    assert.deepEqual(await inBell(w), [])
    assert.equal(await onProfile(who, id), undefined)

    assert.deepEqual(await monthSold(w), [['workshop_ticket', 2000, true]], 'the sale stands where it was, once')
    assert.deepEqual(await today(w), [['refund', -2000, true]])

    const [booking] = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, id))
    assert.deepEqual([booking!.state, booking!.refundOutcome], ['cancelled', 'stripe_refunded'])
    const sales = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
    assert.equal(sales.length, 1, 'two presses opened one Purchase')
    const [sale] = sales
    assert.deepEqual([sale!.id, sale!.status, sale!.totalSgd, sale!.sourceSaleId], [booking!.purchaseId, 'refunded', '2000.00', id])
    assert.equal(sale!.createdAt.toISOString(), SOLD_AT.toISOString(), 'dated when it was sold')
    assert.deepEqual(await harness.db.select().from(schema.receipts).where(eq(schema.receipts.purchaseId, sale!.id)), [])
    const audited = await harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, id), eq(schema.auditLog.action, 'purchase_refunded')))
    assert.deepEqual(audited.map(a => [a.targetTable, a.actorStaffId]), [['bookings', admin.row.id]])
  })

  test('RFD-87 marking one place refunded while its workshop still runs cancels that place alone, and the workshop’s own cancel later owes it nothing', async () => {
    const w = await workshop()
    const [leaves, stays] = [await member(), await member()]
    const left = await place(w, leaves, '500.00')
    const kept = await place(w, stays, '700.00')
    assert.deepEqual([(await onProfile(leaves, left)).refundable, (await onProfile(leaves, left)).cancelled], [true, false])

    assert.equal((await refund(leaves, left)).status, 200)
    const state = async (id: string) => (await harness.db.select().from(schema.bookings).where(eq(schema.bookings.id, id)))[0]!.state
    assert.deepEqual([await state(left), await state(kept)], ['cancelled', 'confirmed'])
    assert.deepEqual(await inBell(w), [])

    await cancel(w)
    assert.deepEqual((await inFinance(w)).places.map((p: any) => p.booking_id), [kept])
    assert.deepEqual(await today(w), [['refund', -500, true]])
  })
})
