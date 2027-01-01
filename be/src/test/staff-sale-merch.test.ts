import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, like } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { billed } from './billing-details-fixture'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import type { StripeFake } from './stripe-fake'

/**
 * Merch an admin sells from the member's page, over HTTP: what the sale leaves
 * behind everywhere a sale of Merch is read, and the rules it shares with every
 * other Staff Sale.
 *
 * Stripe is the in-process fake, and nothing here may call it: the studio took
 * the money itself.
 */
describe('Merch staff sell', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const NAME = `merch-staff-sale-${run}`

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

  type Reply = { status: number; text: string; body: Record<string, any> }
  type Member = { clientId: string; headers: Record<string, string> }
  type Item = { id: string; title: string }

  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<Reply> => {
    const res = await harness.app.request(`/api/v1${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    const json = res.headers.get('content-type')?.includes('json')
    return { status: res.status, text, body: text && json ? JSON.parse(text) : {} }
  }

  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))

  let items = 0
  const item = async (price = '45.00', by: Staff = admin): Promise<Item> => {
    const title = `${NAME} mat ${++items}`
    const made = await call(by.headers, 'POST', '/portal/admin/merch', { title, price_sgd: price })
    assert.equal(made.status, 201, made.text)
    return { id: made.body.id, title }
  }

  const sell = (clientId: string, what: Pick<Item, 'id'>, over: Record<string, unknown> = {}, by: Staff = admin) =>
    call(by.headers, 'POST', `/portal/admin/clients/${clientId}/merch-orders`, {
      request_id: randomUUID(),
      merch_id: what.id,
      price_sgd: '45.00',
      total_sgd: over.price_sgd ?? '45.00',
      payment_method: 'card',
      processed_by: 'customer',
      ...over,
    })
  const GIFT = { price_sgd: '0', payment_method: 'gift', note: 'Prize winner' }
  const sold = async (reply: Promise<Reply>): Promise<string> => {
    const { status, text, body } = await reply
    assert.equal(status, 201, text)
    return body.order_id
  }
  const refused = async (reply: Promise<Reply>, status: number, error: string): Promise<Reply> => {
    const res = await reply
    assert.deepEqual([res.status, res.body.error], [status, error], res.text)
    return res
  }

  const ordersOf = (clientId: string) =>
    harness.db.select().from(schema.merchOrders).where(eq(schema.merchOrders.clientId, clientId))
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
    assert.deepEqual(await ordersOf(clientId), [])
    assert.deepEqual(await salesOf(clientId), [], 'a refused sale records nothing')
    assert.deepEqual(await paymentsOf(clientId), [])
  }

  /** What the member reads at /account/merch. */
  const historyOf = async (who: Member) =>
    (await call(who.headers, 'GET', '/me/merch-orders')).body.orders.map((o: any) => [o.title, o.amount_sgd, o.refunded, o.gift])
  /** The Payments list on the customer's page in the portal. */
  const shownOf = async (clientId: string) => (await call(admin.headers, 'GET', `/portal/admin/clients/${clientId}`)).body.payments
  const refund = (clientId: string, orderId: string) =>
    call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/purchases/${orderId}/refund`, { reason: 'Wrong customer' })

  const books = (methods?: Array<'card' | 'paynow' | 'gift'>) => finance.getFinance(one.id, methods ? { methods } : {})
  const merchLine = async (id: string, methods?: Array<'card' | 'paynow' | 'gift'>) =>
    (await books(methods)).rows.find(r => r.id === id && r.kind === 'merch')
  /** The CSV's lines for one item, each as its columns by name. */
  const csvOf = async (title: string) => {
    const day = 86_400_000
    const period = new URLSearchParams({
      from: new Date(Date.now() - day).toISOString(),
      to: new Date(Date.now() + day).toISOString(),
    })
    const res = await call(admin.headers, 'GET', `/portal/admin/finance/export?${period}`)
    assert.equal(res.status, 200, res.text)
    const [header, ...lines] = res.text.replace(/^\uFEFF/, '').split('\r\n')
    const names = header!.split(',')
    return lines
      .filter(line => line.includes(title))
      .map(line => Object.fromEntries(line.split(',').map((cell, i) => [names[i]!, cell])))
  }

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
  })

  after(async () => {
    if (!harness) return
    try {
      assert.deepEqual(fake.calls, [], 'Merch staff sold reached Stripe')
    } finally {
      fake.restore()
      await fixtures.cleanup()
      await harness.db.delete(schema.merch).where(like(schema.merch.title, `${NAME}%`))
      await harness.db.delete(schema.classPackages).where(like(schema.classPackages.name, `${NAME}%`))
      await harness.close()
    }
  })

  test('MRC-15 Merch sold by card or PayNow is a settled sale, read as one by the member, the customer page and Finance', async () => {
    const mat = await item()
    for (const [method, label] of [
      ['card', 'Card'],
      ['paynow', 'PayNow'],
    ] as const) {
      const who = await member()
      const { clientId } = who
      const id = await sold(sell(clientId, mat, { payment_method: method }))

      const [order, ...others] = await ordersOf(clientId)
      assert.deepEqual(others, [])
      assert.deepEqual(
        [order!.id, order!.merchId, order!.title, order!.amountSgd, order!.stripePaymentIntentId],
        [id, mat.id, mat.title, '45.00', `manual_${id}`],
      )
      const [sale, ...more] = await salesOf(clientId)
      assert.deepEqual(more, [])
      assert.deepEqual(
        [sale!.id, sale!.kind, sale!.status, sale!.totalSgd, sale!.amountPaidSgd, (sale!.metadata as any).sold_by],
        [id, 'merch', 'paid', '45.00', '45.00', 'staff'],
      )
      assert.deepEqual(
        (await paymentsOf(clientId)).map(p => [p.provider, p.method, p.status, p.amountSgd, p.providerAccountId, p.kind]),
        [['manual', method, 'succeeded', '45.00', null, 'merch']],
      )
      const [receipt] = await receiptsOf(clientId)
      assert.equal(receipt!.totalSgd, '45.00')
      assert.deepEqual((receipt!.payments as any[]).map(p => [p.method, p.amountSgd]), [[method, '45.00']])
      assert.equal((await mailTo(clientId, 'purchase_receipt')).length, 1)

      assert.deepEqual(await historyOf(who), [[mat.title, '45.00', false, false]])
      const [shown] = await shownOf(clientId)
      assert.deepEqual(
        [shown.item_name, shown.amount_sgd, shown.status, shown.gift, shown.receipt_id],
        [mat.title, '45.00', 'succeeded', false, receipt!.id],
      )
      assert.deepEqual(shown.sale_refund, {
        purchase_id: id,
        purchase_kind: 'merch',
        amount_sgd: '45.00',
        payment_count: 1,
        by_hand: true,
      })

      const line = await merchLine(id, [method])
      assert.ok(line, 'the Method filter finds it')
      assert.deepEqual(
        [line.method_label, line.list_price_sgd, line.paid_sgd, line.discount_sgd, line.complimentary, line.refunded],
        [label, 45, 45, 0, false, false],
      )

      const [audit] = await harness.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.targetId, id), eq(schema.auditLog.action, 'merch_sold')))
      assert.equal(audit!.actorStaffId, admin.row.id)
    }
    assert.deepEqual(
      (await csvOf(mat.title)).map(r => [r.method, r.money_in_sgd, r.complimentary]).sort(),
      [
        ['Card', '45', ''],
        ['PayNow', '45', ''],
      ],
    )
  })

  test('MRC-16 the item’s price needs no note; any other does, and is never a negative discount', async () => {
    const mat = await item()
    const discounts = async (clientId: string) => {
      const [line] = (await receiptsOf(clientId))[0]!.lines as any[]
      return [line.listPriceSgd, line.amountSgd, line.discounts.map((d: any) => [d.source, d.amountSgd])]
    }

    const cheaper = (await member()).clientId
    const bare = await refused(sell(cheaper, mat, { price_sgd: '40' }), 400, 'reason_required')
    assert.match(bare.body.message, /S\$45\.00 now/, 'it says what the price is')
    await refused(sell(cheaper, mat, { price_sgd: '40', note: '   ' }), 400, 'reason_required')
    await refused(sell(cheaper, mat, { total_sgd: '44' }), 409, 'conflict')
    await nothingSold(cheaper)
    const id = await sold(sell(cheaper, mat, { price_sgd: '40', note: 'Display piece' }))
    assert.deepEqual(await discounts(cheaper), ['45.00', '40.00', [['staff', '5.00']]])
    const line = await merchLine(id)
    assert.deepEqual([line!.list_price_sgd, line!.paid_sgd, line!.discount_sgd], [45, 40, 5])

    const dearer = (await member()).clientId
    const more = await sold(sell(dearer, mat, { price_sgd: '50', note: 'With a strap' }))
    assert.deepEqual(await discounts(dearer), ['50.00', '50.00', []])
    assert.equal((await merchLine(more))!.discount_sgd, 0)

    const wrong = (await member()).clientId
    await refused(sell(wrong, mat, { ...GIFT, note: '' }), 400, 'reason_required')
    await refused(sell(wrong, mat, { ...GIFT, price_sgd: '10' }), 400, 'invalid_price')
    await refused(sell(wrong, mat, { price_sgd: '0', note: 'Free' }), 400, 'invalid_price')
    await nothingSold(wrong)
  })

  test('MRC-17 Merch given as a gift is a S$0 order and settled sale, marked Gift and counted in no total', async () => {
    const mat = await item()
    const who = await member()
    const { clientId } = who

    const before = (await books()).totals
    const id = await sold(sell(clientId, mat, GIFT))
    assert.deepEqual((await books()).totals, before, 'a gift moved a Finance total')

    const [order, ...others] = await ordersOf(clientId)
    assert.deepEqual(others, [])
    assert.deepEqual([order!.id, order!.amountSgd, order!.stripePaymentIntentId], [id, '0.00', null])
    const [sale] = await salesOf(clientId)
    assert.deepEqual(
      [sale!.id, sale!.kind, sale!.status, sale!.totalSgd, (sale!.metadata as any).sold_by],
      [id, 'merch', 'paid', '0.00', 'staff'],
    )
    assert.deepEqual(await paymentsOf(clientId), [], 'nothing was paid')
    const [receipt] = await receiptsOf(clientId)
    assert.deepEqual([receipt!.subtotalSgd, receipt!.discountSgd, receipt!.totalSgd], ['45.00', '45.00', '0.00'])
    assert.deepEqual((receipt!.lines as any[])[0].discounts.map((d: any) => d.label), ['Gift'])
    assert.equal((await mailTo(clientId, 'purchase_receipt')).length, 1)

    assert.deepEqual(await historyOf(who), [[mat.title, '0.00', false, true]])
    const [shown] = await shownOf(clientId)
    assert.deepEqual(
      [shown.item_name, shown.amount_sgd, shown.status, shown.gift, shown.receipt_id],
      [mat.title, '0.00', 'succeeded', true, receipt!.id],
    )
    assert.deepEqual([shown.sale_refund.purchase_id, shown.sale_refund.amount_sgd, shown.sale_refund.payment_count], [id, '0.00', 0])

    const line = await merchLine(id, ['gift'])
    assert.ok(line, 'the Method filter finds it')
    assert.deepEqual(
      [line.method_label, line.list_price_sgd, line.paid_sgd, line.complimentary, line.discount_sgd],
      ['Gift', 45, 0, true, null],
    )
    assert.deepEqual(
      (await csvOf(mat.title)).map(r => [r.method, r.money_in_sgd, r.complimentary]),
      [['Gift', '0', 'yes']],
    )

    // An item that is already free is given the same way.
    const free = await item('0')
    const other = (await member()).clientId
    await refused(sell(other, free, { price_sgd: '0', note: 'Free' }), 400, 'invalid_price')
    const given = await sold(sell(other, free, GIFT))
    assert.equal((await merchLine(given))!.complimentary, true)
  })

  test('MRC-18 the same request sent twice, one after the other or at once, is one order; changed, it is refused, saying what was added', async () => {
    const mat = await item()
    const another = await item()
    for (const how of [{ payment_method: 'card' }, { payment_method: 'paynow' }, GIFT]) {
      const { clientId } = await member()
      const request_id = randomUUID()
      const send = () => sold(sell(clientId, mat, { ...how, request_id }))
      const ids = [...(await Promise.all([send(), send()])), await send()]
      assert.equal(new Set(ids).size, 1)
      assert.equal((await ordersOf(clientId)).length, 1)
      assert.equal((await salesOf(clientId)).length, 1)
      assert.equal((await receiptsOf(clientId)).length, 1)
      assert.equal((await mailTo(clientId, 'purchase_receipt')).length, 1)
      // The same item, however its id is written.
      assert.equal(await sold(sell(clientId, { id: mat.id.toUpperCase() }, { ...how, request_id })), ids[0])

      const changed = await refused(sell(clientId, mat, { ...how, request_id, note: 'Another reason' }), 409, 'conflict')
      assert.match(changed.body.message, /already added/)
      await refused(sell(clientId, another, { ...how, request_id }), 409, 'conflict')
      const swapped = how.payment_method === 'gift' ? { request_id } : { ...GIFT, request_id }
      await refused(sell(clientId, mat, swapped), 409, 'conflict')
      await refused(sell((await member()).clientId, mat, { ...how, request_id }), 409, 'conflict')
      assert.equal((await ordersOf(clientId)).length, 1)
    }
  })

  test('MRC-22 a request sent again for another kind of item is refused in words, whichever was sold first, and records nothing', async () => {
    const mat = await item()
    const [bundle] = await harness.db
      .insert(schema.classPackages)
      .values({ tenantId: one.id, name: `${NAME} bundle`, kind: 'credit_bundle', credits: 5, validityDays: 30, priceSgd: '45.00' })
      .returning({ id: schema.classPackages.id })
    const sale = { price_sgd: '45.00', total_sgd: '45.00', payment_method: 'card', processed_by: 'customer' }
    const sellPackage = (clientId: string, request_id: string) =>
      call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/packages`, {
        ...sale,
        request_id,
        package_kind: 'class',
        package_id: bundle!.id,
      })
    const sellPlace = (clientId: string, request_id: string) =>
      call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/workshop-bookings`, {
        ...sale,
        request_id,
        workshop_id: randomUUID(),
        workshop_tier_id: randomUUID(),
      })
    const toldWhy = async (reply: Promise<Reply>) =>
      assert.match((await refused(reply, 409, 'conflict')).body.message, /already added something else/)

    const merchFirst = (await member()).clientId
    const id = await sold(sell(merchFirst, mat))
    await toldWhy(sellPackage(merchFirst, id))
    await toldWhy(sellPlace(merchFirst, id))
    assert.deepEqual((await salesOf(merchFirst)).map(s => s.kind), ['merch'])

    const packageFirst = (await member()).clientId
    const request_id = randomUUID()
    const added = await sellPackage(packageFirst, request_id)
    assert.equal(added.status, 201, added.text)
    await toldWhy(sell(packageFirst, mat, { request_id }))
    await toldWhy(sell(packageFirst, mat, { ...GIFT, request_id }))
    assert.deepEqual((await salesOf(packageFirst)).map(s => s.kind), ['class_package'])
    assert.deepEqual(await ordersOf(packageFirst), [])
  })

  test('MRC-19 an archived item, another studio’s item or member, an instructor and a blocked member are refused, and nothing is recorded', async () => {
    const mat = await item()
    const archived = await item()
    const done = await call(admin.headers, 'PATCH', `/portal/admin/merch/${archived.id}`, { archived: true })
    assert.equal(done.status, 200, done.text)
    const theirs = await item('45.00', adminAtTwo)
    const { clientId } = await member()

    await refused(sell(clientId, archived), 400, 'merch_not_available')
    await refused(sell(clientId, archived, GIFT), 400, 'merch_not_available')
    await refused(sell(clientId, { id: randomUUID() }), 404, 'merch_not_found')
    await refused(sell(clientId, theirs), 404, 'merch_not_found')
    await refused(sell(clientId, mat, {}, adminAtTwo), 404, 'client_not_found')
    await refused(sell(randomUUID(), mat), 404, 'client_not_found')
    assert.equal((await sell(clientId, mat, {}, instructor)).status, 403)
    await nothingSold(clientId)

    await harness.db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, clientId))
    await refused(sell(clientId, mat), 409, 'client_blocked')
    await nothingSold(clientId)
  })

  test('RFD-94 refunding Merch staff sold is recorded by hand: the order and the Receipt read refunded, the money is out in Finance, and the member is told once', async () => {
    const mat = await item()
    for (const method of ['card', 'paynow'] as const) {
      const who = await member()
      const { clientId } = who
      const id = await sold(sell(clientId, mat, { payment_method: method }))
      const done = await refund(clientId, id)
      assert.equal(done.status, 200, done.text)
      assert.deepEqual([done.body.complete, done.body.by_hand], [true, true])
      await refused(refund(clientId, id), 409, 'already_refunded')

      assert.equal((await salesOf(clientId))[0]!.status, 'refunded')
      assert.ok((await receiptsOf(clientId))[0]!.refundedAt)
      assert.deepEqual(await historyOf(who), [[mat.title, '45.00', true, false]])
      const [shown] = await shownOf(clientId)
      assert.deepEqual([shown.status, shown.gift, shown.sale_refund], ['refunded', false, null])
      assert.ok(shown.refunded_at)
      assert.equal((await merchLine(id))!.refunded, true)
      const [payment] = await paymentsOf(clientId)
      const back = (await books([method])).rows.find(r => r.kind === 'refund' && r.id === payment!.id)
      assert.deepEqual([back!.paid_sgd, back!.refund_of], [-45, mat.title])
      const told = await mailTo(clientId, 'purchase_refunded')
      assert.equal(told.length, 1)
      assert.match(told[0]!.bodyRendered, /refunded in full/)
    }
  })

  test('RFD-95 a gift of Merch is taken back once, with no money and no word of one; a free item the member ordered is not', async () => {
    const mat = await item()
    const who = await member()
    const { clientId } = who
    const id = await sold(sell(clientId, mat, GIFT))

    const refundRows = async () => (await finance.getFinance(one.id, { types: ['refund'] })).rows.length
    const before = await refundRows()
    const raced = await Promise.all([refund(clientId, id), refund(clientId, id)])
    assert.deepEqual(raced.map(r => r.status).sort(), [200, 409], raced.map(r => r.text).join())
    const done = raced.find(r => r.status === 200)!
    assert.deepEqual([done.body.complete, done.body.by_hand, done.body.covered_payment_count], [true, false, 0])

    assert.equal((await salesOf(clientId))[0]!.status, 'refunded')
    assert.ok((await receiptsOf(clientId))[0]!.refundedAt)
    assert.deepEqual(await historyOf(who), [[mat.title, '0.00', true, true]])
    const [shown] = await shownOf(clientId)
    assert.deepEqual([shown.status, shown.gift, shown.sale_refund], ['refunded', true, null])
    assert.ok(shown.refunded_at, 'the page dates it')
    assert.equal(await refundRows(), before, 'no money went out')
    const line = await merchLine(id, ['gift'])
    assert.deepEqual([line!.refunded, line!.complimentary], [true, true])

    const told = await mailTo(clientId, 'purchase_refunded')
    assert.equal(told.length, 1)
    assert.match(told[0]!.bodyRendered, /has taken back this free item/)
    assert.doesNotMatch(told[0]!.bodyRendered, /refunded|free package/i)

    // Their own free order is no Staff Sale: there is nothing to take back.
    const sticker = await item('0')
    const member2 = await member()
    const ordered = await call(
      member2.headers,
      'POST',
      '/me/checkout/merch',
      await billed(harness.app, member2.headers, { merch_id: sticker.id }),
    )
    assert.equal(ordered.status, 201, ordered.text)
    const [own] = await salesOf(member2.clientId)
    await refused(refund(member2.clientId, own!.id), 400, 'purchase_not_refundable')
    assert.deepEqual(await historyOf(member2), [[sticker.title, '0.00', false, false]])
    // Shown, so staff can say who processed it, and with nothing to press but that.
    assert.deepEqual(
      (await shownOf(member2.clientId)).map((p: any) => [p.item_name, p.amount_sgd, p.free, p.gift, p.sale_refund]),
      [[sticker.title, '0.00', true, false, null]],
    )
  })

  test('FIN-116 Merch staff sold reads the same in Finance after its member is permanently deleted', async () => {
    const mat = await item()
    const { clientId } = await member()
    const gift = await sold(sell(clientId, mat, GIFT))
    const cheaper = await sold(sell(clientId, mat, { price_sgd: '40', note: 'Display piece' }))
    const read = async (id: string) => {
      const r = (await merchLine(id))!
      return [r.method_label, r.list_price_sgd, r.paid_sgd, r.discount_sgd, r.complimentary]
    }
    const [totals, lines] = [(await books()).totals, [await read(gift), await read(cheaper)]]

    const gone = await call(admin.headers, 'DELETE', `/portal/admin/clients/${clientId}/permanently`)
    assert.equal(gone.status, 200, gone.text)
    assert.deepEqual((await books()).totals, totals)
    assert.deepEqual([await read(gift), await read(cheaper)], lines)

    for (const id of [gift, cheaper]) {
      await harness.db.delete(schema.merchOrders).where(eq(schema.merchOrders.id, id))
      await harness.db.delete(schema.receipts).where(eq(schema.receipts.purchaseId, id))
      await harness.db.delete(schema.stripePayments).where(eq(schema.stripePayments.purchaseId, id))
      await harness.db.delete(schema.purchases).where(eq(schema.purchases.id, id))
    }
  })

  test('TEN-164 a studio copied from its archive keeps the Merch staff sold: who paid how, which were free, and the Refund of each', async () => {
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
    const mat = await insert('merch', { title: `${NAME} copied mat`, price_sgd: '45.00' })
    const { sellMerchByStaff } = inTenantContext(await import('../services/catalog/merch-staff-sale'))
    const { issueSaleRefund } = inTenantContext(await import('../services/billing/refunds'))
    const { listMerchOrders } = inTenantContext(await import('../services/catalog/merch-orders'))
    for (const [n, how] of [
      { method: 'paynow' as const, priceSgd: '45.00' },
      { method: 'gift' as const, priceSgd: '0.00', note: 'Prize' },
    ].entries()) {
      const buyer = await insert('clients', { email: fixtures.at(`copied-${n}`), name: `Copied ${n}`, phone: '+6580000000' })
      await sellMerchByStaff(source, {
        requestId: randomUUID(),
        clientId: buyer.id,
        merchId: mat.id,
        totalSgd: how.priceSgd,
        processedBy: n === 0 ? staff.id : 'customer',
        actedByStaffId: staff.id,
        ...how,
      })
    }

    await transfer.importTenant(copy, await transfer.exportTenant(source))
    const read = async () =>
      (await finance.getFinance(copy, {})).rows
        .filter(r => r.kind === 'merch')
        .map(r => [r.method_label, r.list_price_sgd, r.paid_sgd, r.complimentary, r.refunded, r.processed_by!.name])
        .sort()
    assert.deepEqual(await read(), [
      ['Gift', 45, 0, true, false, 'Copied 1'],
      ['PayNow', 45, 45, false, false, 'Seller'],
    ])

    const [seller] = await harness.db.select().from(schema.staffUsers).where(eq(schema.staffUsers.tenantId, copy))
    for (const order of await harness.db.select().from(schema.merchOrders).where(eq(schema.merchOrders.tenantId, copy))) {
      const [listed] = await listMerchOrders(copy, order.clientId!)
      assert.equal(listed!.gift, order.amountSgd === '0.00')
      const back = await issueSaleRefund({
        tenantId: copy,
        clientId: order.clientId!,
        purchaseId: order.id,
        reason: 'Mistake',
        actorStaffId: seller!.id,
      })
      assert.equal(back.complete, true)
    }
    assert.deepEqual(await read(), [
      ['Gift', 45, 0, true, true, 'Copied 1'],
      ['PayNow', 45, 45, false, true, 'Seller'],
    ])
    const standing = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.tenantId, source))
    assert.deepEqual(standing.map(p => p.status), ['paid', 'paid'], 'the source is untouched')
  })
})
