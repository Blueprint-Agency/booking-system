import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, between, eq, inArray, isNull, like } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'

/**
 * Who processed each sale: asked of every sale staff add, the customer's by
 * default on one they made, shown, filtered and exported by Finance, and
 * corrected from there or the customer's page.
 *
 * Over HTTP, as staff press it. A member's own purchases are written as the
 * checkout leaves them: a settled Purchase and the payment that settled it.
 */
describe('Who sold a sale', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
  const NAME = `processed-${run}`
  const DAY = 86_400_000

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let seller!: Staff
  let leaver!: Staff
  let instructor!: Staff
  let adminAtTwo!: Staff
  let bundleId!: string
  let unlimitedId!: string
  let matId!: string
  let workshopId!: string
  let tierId!: string
  let locationId!: string

  /** Each scenario has a month of the 2000s to itself, where no other file's rows are. */
  const BASE = Date.UTC(2001, 0, 1) + Math.floor(Math.random() * 300) * DAY
  let months = 0
  const aMonth = () => {
    const start = BASE + months++ * 40 * DAY
    return {
      on: (day: number) => new Date(start + day * DAY + 10 * 3_600_000),
      period: { from: new Date(start).toISOString(), to: new Date(start + 35 * DAY).toISOString() },
    }
  }
  type Month = ReturnType<typeof aMonth>

  type Reply = { status: number; text: string; body: Record<string, any> }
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
  const ok = async (reply: Promise<Reply>, status = 200) => {
    const res = await reply
    assert.equal(res.status, status, res.text)
    return res.body
  }
  const refused = async (reply: Promise<Reply>, status: number, error: string) => {
    const res = await reply
    assert.deepEqual([res.status, res.body.error], [status, error], res.text)
    return res
  }

  type Member = Awaited<ReturnType<typeof fixtures.memberAt>>
  const CUSTOMER_NAME = 'Ada Lovelace'
  let members = 0
  const member = (): Promise<Member> => fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))

  const onDay = async <T>(day: Date, act: () => Promise<T>): Promise<T> => {
    harness.clock.set(day)
    try {
      return await act()
    } finally {
      harness.clock.reset()
    }
  }

  /** Each thing staff can sell from the member's page: where it is sent, and what is sent. */
  const sales = () =>
    [
      ['packages', { package_kind: 'class', package_id: bundleId, price_sgd: '180.00', total_sgd: '180.00' }],
      ['merch-orders', { merch_id: matId, price_sgd: '45.00', total_sgd: '45.00' }],
      ['workshop-bookings', { workshop_id: workshopId, workshop_tier_id: tierId, price_sgd: '90.00', total_sgd: '90.00' }],
    ] as const
  const sell = (who: Member, [path, what]: readonly [string, object], over: Record<string, unknown> = {}) =>
    call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/${path}`, {
      request_id: randomUUID(),
      payment_method: 'card',
      ...what,
      ...over,
    })

  /** A plan, as a grant leaves it. With no `purchaseId`, one brought over from the studio's old system. */
  const plan = async (who: Member, at: Date, paid: string, purchaseId?: string, over: Record<string, unknown> = {}) => {
    const [row] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId: one.id,
        clientId: who.clientId,
        kind: 'credit_bundle',
        sourceClassPackageId: bundleId,
        validityDays: 30,
        creditsOrSessionsRemaining: 5,
        amountPaidSgd: paid,
        listPriceSgd: paid,
        purchasedAt: at,
        purchaseId,
        ...over,
      })
      .returning({ id: schema.clientPackages.id })
    return row!.id
  }
  /** A bundle the member bought in the app. */
  const bought = async (who: Member, at: Date, paid: string, provider: 'stripe' | 'paynow', refundedAt?: Date) => {
    const [sale] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId: one.id,
        clientId: who.clientId,
        kind: 'class_package',
        totalSgd: paid,
        amountPaidSgd: refundedAt ? '0.00' : paid,
        status: refundedAt ? 'refunded' : 'paid',
        createdAt: at,
        settledAt: at,
      })
      .returning({ id: schema.purchases.id })
    const packageId = await plan(who, at, paid, sale!.id)
    await harness.db.insert(schema.stripePayments).values({
      tenantId: one.id,
      clientId: who.clientId,
      purchaseId: sale!.id,
      clientPackageId: packageId,
      paymentIntentId: `pi_${randomUUID()}`,
      kind: 'class_package',
      provider,
      amountSgd: paid,
      status: refundedAt ? 'refunded' : 'succeeded',
      refundedAt,
      createdAt: at,
    })
    return { packageId, purchaseId: sale!.id }
  }

  const ledger = (query: Record<string, string>) =>
    ok(call(admin.headers, 'GET', `/portal/admin/finance?${new URLSearchParams(query)}`))
  const lineOf = async (month: Month, id: string) => {
    const { rows } = await ledger(month.period)
    const line = rows.find((r: any) => r.id === id)
    assert.ok(line, `no Finance row for ${id}`)
    return line
  }
  type Sale = { of: string; id: string }
  const setProcessor = (sale: Sale, processed_by: unknown, by: Record<string, string> = admin.headers) =>
    call(by, 'PUT', `/portal/admin/finance/sales/${sale.of}/${sale.id}/processed-by`, { processed_by })
  /** The changes the audit log holds of one sale, oldest first. */
  const changesOf = async ({ id }: Sale) =>
    (
      await harness.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.targetId, id), like(schema.auditLog.action, 'PUT %/processed-by')))
        .orderBy(schema.auditLog.createdAt)
    ).map(a => [a.actorStaffId, (a.payload as any).detail.processed_by.from, (a.payload as any).detail.processed_by.to])

  const named = (staff: Staff, name: string) =>
    harness.db.update(schema.staffUsers).set({ name }).where(eq(schema.staffUsers.id, staff.row.id))

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    fixtures = memberFixtures(harness, schema, `${NAME}.test`)
    one = harness.tenants.one
    two = harness.tenants.two
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    seller = await fixtures.staffAt(one, fixtures.at('seller'), 'admin')
    leaver = await fixtures.staffAt(one, fixtures.at('leaver'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
    adminAtTwo = await fixtures.staffAt(two, fixtures.at('admin-two'), 'admin')
    await named(admin, `Typist ${run}`)
    await named(seller, `Seller ${run}`)
    await named(leaver, `Leaver ${run}`)

    const insert = async (table: string, values: Record<string, unknown>) =>
      ((await fixtures.insertRow(table, one.id, values)) as { id: string }).id
    bundleId = await insert('class_packages', {
      name: `${NAME} bundle`, kind: 'credit_bundle', credits: 5, validity_days: 30, duration_months: null, price_sgd: '180.00', status: 'active',
    })
    unlimitedId = await insert('class_packages', {
      name: `${NAME} unlimited`, kind: 'unlimited', credits: null, validity_days: null, duration_months: 1, price_sgd: '300.00', status: 'active',
    })
    matId = await insert('merch', { title: `${NAME} mat`, price_sgd: '45.00' })
    locationId = await insert('locations', { name: `${NAME} studio` })
    workshopId = await insert('workshops', { name: `${NAME} workshop`, location_id: locationId })
    tierId = await insert('workshop_tiers', { workshop_id: workshopId, name: 'Full', regular_price_sgd: '90.00', ord: 1 })
    const dayId = await insert('workshop_days', {
      workshop_id: workshopId,
      capacity_online: 50,
      starts_at: new Date(Date.now() + 60 * DAY).toISOString(),
      ends_at: new Date(Date.now() + 60 * DAY + 3_600_000).toISOString(),
    })
    await insert('workshop_tier_days', { workshop_tier_id: tierId, workshop_day_id: dayId })
  })

  after(async () => {
    if (!harness) return
    await fixtures.cleanup()
    // The sales of the members deleted here name nobody, so nothing above finds
    // them: a later run on this database could meet them in its own months.
    const nobodys = (t: typeof schema.purchases | typeof schema.merchOrders) =>
      and(eq(t.tenantId, one.id), isNull(t.clientId), between(t.createdAt, new Date(BASE), new Date(BASE + months * 40 * DAY)))
    const left = (await harness.db.select({ id: schema.purchases.id }).from(schema.purchases).where(nobodys(schema.purchases))).map(p => p.id)
    for (const t of [schema.receipts, schema.stripePayments]) await harness.db.delete(t).where(inArray(t.purchaseId, left))
    await harness.db.delete(schema.purchases).where(inArray(schema.purchases.id, left))
    await harness.db.delete(schema.merchOrders).where(nobodys(schema.merchOrders))
    await harness.close()
  })

  test('FIN-117 no sale is added until staff say who sold it: every form is refused without it, and records nothing', async () => {
    for (const what of sales()) {
      const who = await member()
      for (const missing of [{}, { processed_by: null }]) {
        const { body } = await refused(sell(who, what, missing), 400, 'processed_by_required')
        assert.equal(body.message, 'Choose who sold this. If the form does not ask, reload the page and try again.', what[0])
      }
      const recorded = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
      assert.deepEqual(recorded, [], what[0])
    }
  })

  test('FIN-117 a sale is sold by its own customer or by somebody on this studio’s staff now, and by nobody else', async () => {
    const who = await member()
    const another = await member()
    const past = await fixtures.staffAt(one, fixtures.at('past'), 'admin')
    await harness.db
      .update(schema.staffUsers)
      .set({ status: 'archived', archivedAt: new Date() })
      .where(eq(schema.staffUsers.id, past.row.id))
    for (const what of sales()) {
      for (const [whose, id] of [
        ['another studio’s staff', adminAtTwo.row.id],
        ['another customer', another.clientId],
        ['the customer, by id', who.clientId],
        ['somebody who has left', past.row.id],
      ] as const) {
        const res = await sell(who, what, { processed_by: id })
        assert.deepEqual([res.status, res.body.error], [400, 'processed_by_invalid'], `${what[0]}: ${whose}`)
        assert.equal(res.body.message, 'Sold by must be the customer or someone on your staff. Reload the page and choose again.')
      }
      const { body } = await refused(sell(who, what, { processed_by: 'me' }), 400, 'invalid_request')
      assert.equal(body.message, 'Sold by must be the customer or someone on your staff.')
    }
    const recorded = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
    assert.deepEqual(recorded, [])
  })

  test('FIN-117 an Add-On staff attach at a price is a sale too: refused without it, and correcting its amount does not ask again', async () => {
    const who = await member()
    const planId = await plan(who, new Date(), '300.00', undefined, {
      kind: 'unlimited', sourceClassPackageId: unlimitedId, locationId, durationMonths: 1, validityDays: null, creditsOrSessionsRemaining: null,
    })
    const attach = (paid_sgd: number | null, over: object = {}) =>
      call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/packages/${planId}/cross-location`, { paid_sgd, reason: 'Counter', ...over })
    await refused(attach(50, { method: 'cash' }), 400, 'processed_by_required')
    const [before] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, planId))
    assert.equal(before!.crossLocationPaidSgd, null, 'the refusal left the plan as it was')

    await ok(attach(50, { method: 'cash', processed_by: seller.row.id }))
    await ok(attach(40))
    const [sale, ...others] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
    assert.deepEqual(others, [])
    assert.deepEqual([sale!.processedBy, sale!.processedByStaffId], ['staff', seller.row.id])
    const details = await ok(call(admin.headers, 'GET', `/portal/admin/finance/sales/purchase/${sale!.id}`))
    assert.equal(details.added_by, `Typist ${run}`)
  })

  test('FIN-118 a sale the customer made is theirs without anybody saying so, one staff added is whoever they chose, and an older or imported one is Not set', async () => {
    const month = aMonth()
    const who = await member()
    const card = await bought(who, month.on(1), '100.00', 'stripe')
    const paynow = await bought(who, month.on(2), '101.00', 'paynow')
    const imported = await plan(who, month.on(3), '102.00')
    const free = await fixtures.insertRow('merch_orders', one.id, {
      client_id: who.clientId, title: `${NAME} sticker`, amount_sgd: '0.00', created_at: month.on(4).toISOString(),
    })
    const added = await onDay(month.on(5), () => ok(sell(who, sales()[0], { processed_by: seller.row.id }), 201))
    const older = await onDay(month.on(6), () => ok(sell(who, sales()[0], { processed_by: 'customer' }), 201))
    // As the release before this one recorded a sale staff added.
    const [olderPlan] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, older.client_package_id))
    await harness.db.update(schema.purchases).set({ processedBy: null }).where(eq(schema.purchases.id, olderPlan!.purchaseId!))

    const shown = async () => {
      const names = new Map((await ledger(month.period)).rows.map((r: any) => [r.id, [r.processed_by.by, r.processed_by.name]]))
      return [card.packageId, paynow.packageId, imported, free.id as string, added.client_package_id, older.client_package_id].map(id => names.get(id))
    }
    assert.deepEqual(await shown(), [
      ['customer', CUSTOMER_NAME],
      ['customer', CUSTOMER_NAME],
      ['not_set', 'Not set'],
      ['customer', CUSTOMER_NAME],
      ['staff', `Seller ${run}`],
      ['not_set', 'Not set'],
    ])

    // Their name goes with them, and what is said of each sale does not change.
    await ok(call(admin.headers, 'DELETE', `/portal/admin/clients/${who.clientId}/permanently`))
    assert.deepEqual(await shown(), [
      ['customer', 'Customer'],
      ['customer', 'Customer'],
      ['not_set', 'Not set'],
      ['customer', 'Customer'],
      ['staff', `Seller ${run}`],
      ['not_set', 'Not set'],
    ])
  })

  test('FIN-119, FIN-156 the filter narrows the rows, In and Out and the CSV together: a Refund goes with its sale, and instructor pay drops out', async () => {
    const month = aMonth()
    const who = await member()
    await bought(who, month.on(1), '100.00', 'stripe')
    await bought(who, month.on(2), '70.00', 'paynow', month.on(9))
    await plan(who, month.on(3), '60.00')
    const sold = async (day: number, by: string) => {
      const { client_package_id } = await onDay(month.on(day), () => ok(sell(who, sales()[0], { processed_by: by }), 201))
      const [row] = await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, client_package_id))
      return row!
    }
    await sold(4, 'customer')
    await sold(5, seller.row.id)
    const given = await sold(6, seller.row.id)
    await ok(call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/packages/${given.id}/refund`, { reason: 'Wrong customer' }))
    // Dated in the month, where the press dated it now.
    await harness.db.update(schema.stripePayments).set({ refundedAt: month.on(8) }).where(eq(schema.stripePayments.purchaseId, given.purchaseId!))
    await ok(
      call(admin.headers, 'POST', '/portal/admin/finance/manual', {
        instructor_id: instructor.row.id, amount_sgd: 25, label: 'Cover', entry_date: month.on(7).toISOString(),
      }),
      201,
    )

    const figures = async (processed_by?: string) => {
      const query = { ...month.period, ...(processed_by ? { processed_by } : {}) }
      const { rows, in_sgd, out_sgd, totals } = await ledger(query)
      const csv = await call(admin.headers, 'GET', `/portal/admin/finance/export?${new URLSearchParams(query)}`)
      assert.equal(csv.status, 200, csv.text)
      const [header, ...lines] = csv.text.replace(/^\uFEFF/, '').split('\r\n')
      const column = header!.split(',').indexOf('Staff')
      assert.ok(column > 0, header)
      assert.deepEqual(
        lines.map(l => l.split(',')[column]),
        rows.map((r: any) => (r.processed_by?.by === 'customer' ? 'Self-purchase' : (r.processed_by?.name ?? r.instructor_name ?? ''))),
        'the CSV has the same rows, saying the same',
      )
      return { count: rows.length, in: in_sgd, out: out_sgd, pay: totals.instructor_pay_sgd }
    }
    assert.deepEqual(await figures(), { count: 9, in: 770, out: 275, pay: 25 })
    assert.deepEqual(await figures('customer'), { count: 4, in: 350, out: 70, pay: 0 })
    assert.deepEqual(await figures(seller.row.id), { count: 3, in: 360, out: 180, pay: 0 })
    assert.deepEqual(await figures('not_set'), { count: 1, in: 60, out: 0, pay: 0 })
    // Instructor pay is the instructor's (owner, January 2027): their one entry, and no sale.
    assert.deepEqual(await figures(instructor.row.id), { count: 1, in: 0, out: 25, pay: 25 })
    assert.deepEqual(await figures(admin.row.id), { count: 0, in: 0, out: 0, pay: 0 }, 'who typed it in did not process it')
    assert.deepEqual(await figures(adminAtTwo.row.id), { count: 0, in: 0, out: 0, pay: 0 })
    // With the other filters, as well as alone.
    assert.equal((await ledger({ ...month.period, processed_by: seller.row.id, side: 'refunds' })).rows.length, 1)
    assert.equal((await call(admin.headers, 'GET', '/portal/admin/finance?processed_by=anyone')).status, 400)
  })

  test('FIN-120, FIN-142 who sold any sale can be corrected, however it was made, and the filter, the audit log and a later Refund follow', async () => {
    const month = aMonth()
    const who = await member()
    const own = await bought(who, month.on(1), '100.00', 'stripe')
    const imported = await plan(who, month.on(2), '60.00')
    const [place] = await harness.db
      .insert(schema.bookings)
      .values({
        tenantId: one.id, clientId: who.clientId, kind: 'workshop', workshopId, workshopTierId: tierId,
        listPriceSgd: '90.00', amountPaidSgd: '90.00', bookedAt: month.on(3), qrToken: `qr-${randomUUID()}`, code: randomUUID().slice(0, 8),
      })
      .returning({ id: schema.bookings.id })
    const order = (await onDay(month.on(4), () => ok(sell(who, sales()[1], { processed_by: seller.row.id }), 201))).order_id
    const free = (await fixtures.insertRow('merch_orders', one.id, {
      client_id: who.clientId, title: `${NAME} sticker`, amount_sgd: '0.00', created_at: month.on(5).toISOString(),
    })).id as string

    for (const [what, rowId, was, from] of [
      ['a purchase of their own', own.packageId, 'customer', 'customer'],
      ['an imported package', imported, 'not_set', null],
      ['an imported workshop place', place!.id, 'not_set', null],
      ['Merch staff added', order, 'staff', seller.row.id],
      ['a free item they ordered', free, 'customer', 'customer'],
    ] as const) {
      const before = (await lineOf(month, rowId)).processed_by
      assert.equal(before.by, was, what)
      // To somebody who has since left, as an old sale may have been.
      const answer = await ok(setProcessor(before.sale, leaver.row.id))
      assert.deepEqual(answer.processed_by, { by: 'staff', staff_id: leaver.row.id, name: `Leaver ${run}`, sale: before.sale }, what)
      // And in the next export, read afresh.
      const file = await call(admin.headers, 'GET', `/portal/admin/finance/export?${new URLSearchParams({ ...month.period, processed_by: leaver.row.id })}`)
      assert.equal(file.text.split('\r\n').length, 2, `FIN-142 ${what}`)
      assert.ok(file.text.includes(`,Leaver ${run},`), what)
      const after = (await lineOf(month, rowId)).processed_by
      assert.deepEqual([after.by, after.staff_id, after.name], ['staff', leaver.row.id, `Leaver ${run}`], what)
      // And to the customer.
      await ok(setProcessor(before.sale, 'customer'))
      assert.deepEqual((await lineOf(month, rowId)).processed_by.name, CUSTOMER_NAME, what)
      assert.deepEqual(
        await changesOf(before.sale),
        [
          [admin.row.id, from, leaver.row.id],
          [admin.row.id, leaver.row.id, 'customer'],
        ],
        what,
      )
      // Once set, it cannot be emptied.
      for (const empty of [null, undefined]) await refused(setProcessor(before.sale, empty), 400, 'processed_by_required')
      await refused(setProcessor(before.sale, 'not_set'), 400, 'invalid_request')
      await refused(setProcessor(before.sale, adminAtTwo.row.id), 400, 'processed_by_invalid')
      assert.equal((await changesOf(before.sale)).length, 2, 'a refused change is no change')
      await ok(setProcessor(before.sale, seller.row.id))
    }
    assert.equal((await ledger({ ...month.period, processed_by: seller.row.id })).rows.length, 5)
    assert.equal((await ledger({ ...month.period, processed_by: 'customer' })).rows.length, 0)

    // An imported package is given a Purchase when it is refunded, which goes on saying it.
    await ok(call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/packages/${imported}/refund`, { reason: 'Moved away' }))
    const refunded = (await lineOf(month, imported)).processed_by
    assert.deepEqual([refunded.sale.of, refunded.name], ['purchase', `Seller ${run}`])
    // A page opened before the Refund still names the package: the change lands on the sale all the same.
    await ok(setProcessor({ of: 'package', id: imported }, leaver.row.id))
    assert.equal((await lineOf(month, imported)).processed_by.name, `Leaver ${run}`)

    // So does an imported workshop place whose booking goes with its member.
    await ok(call(admin.headers, 'DELETE', `/portal/admin/clients/${who.clientId}/permanently`))
    const { rows } = await ledger({ ...month.period, processed_by: seller.row.id })
    assert.deepEqual(rows.map((r: any) => r.type).sort(), ['credit', 'merch', 'merch', 'workshop'])
  })

  test('FIN-121 only the studio’s own Admins may read or change who sold a sale', async () => {
    const who = await member()
    const { purchaseId } = await bought(who, aMonth().on(1), '100.00', 'stripe')
    const sale = { of: 'purchase', id: purchaseId }
    const paths = ['/portal/admin/finance/processors', `/portal/admin/finance/sales/purchase/${purchaseId}`]

    await refused(setProcessor(sale, seller.row.id, instructor.headers), 403, 'forbidden_role')
    for (const path of paths) await refused(call(instructor.headers, 'GET', path), 403, 'forbidden_role')
    await refused(setProcessor(sale, 'customer', who.headers), 401, 'invalid_token')
    await refused(setProcessor(sale, adminAtTwo.row.id, adminAtTwo.headers), 404, 'purchase_not_found')
    const theirs = await ok(call(adminAtTwo.headers, 'GET', paths[0]!))
    assert.ok(theirs.staff.every((s: any) => s.id !== seller.row.id), 'another studio’s staff are not offered')

    const [row] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, purchaseId))
    assert.deepEqual([row!.processedBy, row!.processedByStaffId], [null, null])
  })

  test('FIN-121 what is not a sale has nobody to process it: an unfinished purchase, a class booking, an id that is nothing', async () => {
    const who = await member()
    const [open] = await harness.db
      .insert(schema.purchases)
      .values({ tenantId: one.id, clientId: who.clientId, kind: 'merch', totalSgd: '45.00', status: 'open' })
      .returning({ id: schema.purchases.id })
    const booking = await fixtures.insertRow('bookings', one.id, { client_id: who.clientId })
    for (const sale of [
      { of: 'purchase', id: open!.id },
      { of: 'booking', id: booking.id as string },
      { of: 'package', id: randomUUID() },
      { of: 'order', id: randomUUID() },
    ]) {
      await refused(setProcessor(sale, seller.row.id), 404, 'purchase_not_found')
    }
  })

  test('FIN-122 a sale’s details say who recorded it and who confirmed its PayNow, apart from who sold it', async () => {
    const month = aMonth()
    const who = await member()
    for (const what of sales()) {
      const { client_package_id, order_id, booking_id } = await onDay(month.on(1), () => ok(sell(who, what, { processed_by: seller.row.id }), 201))
      const { sale, name } = (await lineOf(month, client_package_id ?? order_id ?? booking_id)).processed_by
      assert.equal(name, `Seller ${run}`)
      const details = await ok(call(admin.headers, 'GET', `/portal/admin/finance/sales/${sale.of}/${sale.id}`))
      assert.deepEqual(details, { added_by: `Typist ${run}`, paynow_confirmed_by: null }, what[0])
    }
    const { purchaseId } = await bought(who, month.on(2), '100.00', 'paynow')
    await harness.db.insert(schema.paynowPayments).values({
      tenantId: one.id, purchaseId, amountSgd: '100.00', status: 'confirmed', decidedAt: month.on(2), decidedByStaffId: seller.row.id,
    })
    assert.deepEqual(await ok(call(admin.headers, 'GET', `/portal/admin/finance/sales/purchase/${purchaseId}`)), {
      added_by: null,
      paynow_confirmed_by: `Seller ${run}`,
    })
  })

  const confirmedBy = async (purchaseId: string) =>
    (await ok(call(admin.headers, 'GET', `/portal/admin/finance/sales/purchase/${purchaseId}`))).paynow_confirmed_by
  const purchaseOf = async (who: Member) => {
    const [sale, ...others] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
    assert.deepEqual(others, [])
    return sale!.id
  }

  test('FIN-157 PayNow taken at the desk was confirmed by whoever recorded the sale, given back since or not; card, cash and a gift by nobody', async () => {
    for (const what of sales()) {
      const who = await member()
      await ok(sell(who, what, { payment_method: 'paynow', processed_by: seller.row.id }), 201)
      const id = await purchaseOf(who)
      assert.equal(await confirmedBy(id), `Typist ${run}`, what[0])
      await harness.db.update(schema.stripePayments).set({ status: 'refunded', refundedAt: new Date() }).where(eq(schema.stripePayments.purchaseId, id))
      assert.equal(await confirmedBy(id), `Typist ${run}`, `${what[0]}, refunded`)

      for (const over of [{ payment_method: 'card' }, { payment_method: 'cash' }, { payment_method: 'gift', price_sgd: '0.00', total_sgd: '0.00', note: 'A present' }]) {
        const other = await member()
        await ok(sell(other, what, { processed_by: seller.row.id, ...over }), 201)
        assert.equal(await confirmedBy(await purchaseOf(other)), null, `${what[0]}, ${over.payment_method}`)
      }
    }
  })

  test('FIN-157 an Add-On sold by PayNow before its sale left an audit entry is named from the plan’s history, in its details and the export', async () => {
    const who = await member()
    const planId = await plan(who, new Date(), '300.00', undefined, {
      kind: 'unlimited', sourceClassPackageId: unlimitedId, locationId, durationMonths: 1, validityDays: null, creditsOrSessionsRemaining: null,
    })
    await ok(
      call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/packages/${planId}/cross-location`, {
        paid_sgd: 50, reason: 'Counter', method: 'paynow', processed_by: seller.row.id,
      }),
    )
    const id = await purchaseOf(who)
    assert.equal(await confirmedBy(id), `Typist ${run}`)
    // As the release before the entry left it. A correction by somebody else since is not the sale.
    const withoutEntry = await harness.db
      .update(schema.auditLog)
      .set({ payload: {} })
      .where(and(eq(schema.auditLog.targetId, planId), eq(schema.auditLog.action, 'add_on_sold')))
      .returning({ id: schema.auditLog.id })
    assert.equal(withoutEntry.length, 1)
    await ok(call(seller.headers, 'POST', `/portal/admin/clients/${who.clientId}/packages/${planId}/cross-location`, { paid_sgd: 37, reason: 'Typed wrong' }))
    assert.equal(await confirmedBy(id), `Typist ${run}`)

    const period = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() }
    const file = await call(admin.headers, 'GET', `/portal/admin/finance/export?${new URLSearchParams({ ...period, type: 'addon', processed_by: seller.row.id })}`)
    const [header, ...lines] = file.text.replace(/^\uFEFF/, '').split('\r\n')
    assert.equal(header!.split(',').at(-1), 'Recorded by')
    const amount = header!.split(',').indexOf('Amount')
    assert.deepEqual(lines.map(l => l.split(',')).filter(l => l[amount] === '37').map(l => l.at(-1)), [`Typist ${run}`], file.text)
  })

  test('FIN-157 a sale paid several ways names each who confirmed a PayNow part, and one nobody is known for names nobody', async () => {
    const month = aMonth()
    const who = await member()
    const pay = (purchaseId: string, provider: 'stripe' | 'manual', method: string) =>
      harness.db.insert(schema.stripePayments).values({
        tenantId: one.id, clientId: who.clientId, purchaseId, paymentIntentId: `pi_${randomUUID()}`, kind: 'class_package', provider, method, amountSgd: '10.00', status: 'succeeded',
      })
    const recordedBy = (purchaseId: string, staff: Staff) =>
      harness.db.insert(schema.auditLog).values({
        tenantId: one.id, actorStaffId: staff.row.id, actorType: 'staff', action: 'package_added', targetTable: 'clients', targetId: who.clientId, payload: { purchaseId },
      })

    // Part by card through Stripe, part by PayNow staff recorded.
    const mixed = await bought(who, month.on(1), '100.00', 'stripe')
    assert.equal(await confirmedBy(mixed.purchaseId), null)
    await pay(mixed.purchaseId, 'manual', 'paynow')
    assert.equal(await confirmedBy(mixed.purchaseId), null, 'nobody is known to have recorded it')
    await recordedBy(mixed.purchaseId, admin)
    assert.equal(await confirmedBy(mixed.purchaseId), `Typist ${run}`)

    // PayNow in the app, and more of it at the desk.
    const both = await bought(who, month.on(2), '100.00', 'paynow')
    await harness.db.insert(schema.paynowPayments).values({
      tenantId: one.id, purchaseId: both.purchaseId, amountSgd: '100.00', status: 'confirmed', decidedAt: month.on(2), decidedByStaffId: seller.row.id,
    })
    await pay(both.purchaseId, 'manual', 'paynow')
    await recordedBy(both.purchaseId, admin)
    assert.equal(await confirmedBy(both.purchaseId), `Seller ${run}, Typist ${run}`)

    // PayNow through Stripe is confirmed by Stripe, and a card on the studio's own machine by nobody.
    const other = await bought(who, month.on(3), '100.00', 'stripe')
    await pay(other.purchaseId, 'stripe', 'paynow')
    await pay(other.purchaseId, 'manual', 'card')
    await recordedBy(other.purchaseId, admin)
    assert.equal(await confirmedBy(other.purchaseId), null)
  })

  test('FIN-122 somebody who has left is still named on their sales, and offered by the filter only while they have some', async () => {
    const month = aMonth()
    const who = await member()
    const going = await fixtures.staffAt(one, fixtures.at('going'), 'admin')
    await named(going, `Going ${run}`)
    const listed = async () => {
      const { staff } = await ok(call(admin.headers, 'GET', '/portal/admin/finance/processors'))
      const s = staff.find((x: any) => x.id === going.row.id)
      return s && [s.name, s.left, s.has_sales]
    }
    assert.deepEqual(await listed(), [`Going ${run}`, false, false])
    const { client_package_id } = await onDay(month.on(1), () => ok(sell(who, sales()[0], { processed_by: going.row.id }), 201))
    await ok(call(admin.headers, 'POST', `/portal/admin/staff/${going.row.id}/archive`))
    assert.deepEqual(await listed(), [`Going ${run}`, true, true])
    assert.equal((await lineOf(month, client_package_id)).processed_by.name, `Going ${run}`)
    assert.equal((await ledger({ ...month.period, processed_by: going.row.id })).rows.length, 1)
  })

  test('FIN-123 the customer’s page says who sold each package, workshop place and payment, and a change there is the one Finance reads', async () => {
    const month = aMonth()
    const who = await member()
    const own = await bought(who, month.on(1), '100.00', 'stripe')
    const imported = await plan(who, month.on(2), '60.00')
    await onDay(month.on(3), () => ok(sell(who, sales()[1], { processed_by: seller.row.id }), 201))
    const { booking_id } = await onDay(month.on(4), () => ok(sell(who, sales()[2], { processed_by: 'customer' }), 201))
    const page = async () => {
      const p = await ok(call(admin.headers, 'GET', `/portal/admin/clients/${who.clientId}`))
      const packages = new Map([...p.packages, ...p.past_packages].map((x: any) => [x.id, x.processed_by]))
      return {
        own: packages.get(own.packageId),
        imported: packages.get(imported),
        place: p.workshop_purchases.find((w: any) => w.booking_id === booking_id).processed_by,
        payments: Object.fromEntries(p.payments.map((x: any) => [x.kind, x.processed_by.name])),
      }
    }
    const before = await page()
    assert.deepEqual(
      [before.own.name, before.imported.name, before.place.name],
      [CUSTOMER_NAME, 'Not set', CUSTOMER_NAME],
    )
    assert.deepEqual(before.payments, { class_package: CUSTOMER_NAME, merch: `Seller ${run}`, workshop: CUSTOMER_NAME })

    await ok(setProcessor(before.own.sale, seller.row.id))
    await ok(setProcessor(before.imported.sale, admin.row.id))
    const after = await page()
    assert.deepEqual([after.own.name, after.imported.name, after.payments.class_package], [`Seller ${run}`, `Typist ${run}`, `Seller ${run}`])
    assert.equal((await lineOf(month, own.packageId)).processed_by.name, `Seller ${run}`)
    assert.equal((await lineOf(month, imported)).processed_by.name, `Typist ${run}`)
  })

  test('FIN-126 every purchase Finance lists for a customer can be changed from their page, those with no payment and nothing to refund included', async () => {
    const month = aMonth()
    const who = await member()
    const place = async (day: number, over: Record<string, unknown> = {}) => {
      const [row] = await harness.db
        .insert(schema.bookings)
        .values({
          tenantId: one.id, clientId: who.clientId, kind: 'workshop', workshopId, workshopTierId: tierId,
          listPriceSgd: '90.00', amountPaidSgd: '90.00', bookedAt: month.on(day), qrToken: `qr-${randomUUID()}`, code: randomUUID().slice(0, 8), ...over,
        })
        .returning({ id: schema.bookings.id })
      return row!.id
    }
    const sticker = (await fixtures.insertRow('merch_orders', one.id, {
      client_id: who.clientId, title: `${NAME} sticker`, amount_sgd: '0.00', created_at: month.on(1).toISOString(),
    })).id as string
    const given = (await onDay(month.on(3), () =>
      ok(sell(who, sales()[2], { payment_method: 'gift', price_sgd: '0', total_sgd: '0', note: 'Prize', processed_by: seller.row.id }), 201))).booking_id
    // A free place is dated by the database, which no test clock moves.
    await harness.db.update(schema.bookings).set({ bookedAt: month.on(3) }).where(eq(schema.bookings.id, given))
    // An import is not asked whether they hold a place already.
    const imported = await place(2)
    const cancelled = await place(4, { listPriceSgd: '0.00', amountPaidSgd: '0.00', state: 'cancelled', cancelledAt: month.on(5) })
    const noShow = await place(5, { state: 'no_show', checkInState: 'no_show' })
    const [team] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId: one.id, clientId: who.clientId, kind: 'corporate_package', totalSgd: '0.00', status: 'paid', createdAt: month.on(6), settledAt: month.on(6),
        lines: [{ description: `${NAME} team`, quantity: 1, listPriceSgd: '0.00', discountSgd: '0.00', discounts: [], amountSgd: '0.00' }],
      })
      .returning({ id: schema.purchases.id })
    await bought(who, month.on(7), '100.00', 'stripe')
    await bought(who, month.on(8), '70.00', 'paynow', month.on(9))
    await plan(who, month.on(10), '60.00')
    await onDay(month.on(11), () => ok(sell(who, sales()[1], { processed_by: 'customer' }), 201))

    const page = () => ok(call(admin.headers, 'GET', `/portal/admin/clients/${who.clientId}`))
    /** Each sale on the page, as often as it is listed. */
    const shown = (p: any): string[] =>
      [...p.packages, ...p.past_packages, ...p.workshop_purchases, ...p.payments].flatMap((x: any) =>
        x.processed_by ? [`${x.processed_by.sale.of}:${x.processed_by.sale.id}`] : [],
      )
    const inFinance = async () => {
      const { rows } = await ledger(month.period)
      return [...new Set<string>(rows.map((r: any) => `${r.processed_by.sale.of}:${r.processed_by.sale.id}`))]
    }

    // While the two places stand, they are the workshop purchases they always were, with their Refund.
    const standing = await page()
    const listed = (p: any) => p.workshop_purchases.map((w: any) => [w.booking_id, w.refundable])
    assert.deepEqual(new Map(listed(standing)), new Map([[imported, true], [given, true]]))
    assert.deepEqual((await inFinance()).filter(s => !shown(standing).includes(s)), [])

    for (const id of [imported, given]) {
      await ok(call(admin.headers, 'POST', `/portal/admin/clients/${who.clientId}/workshop-bookings/${id}/refund`, { reason: 'Mistake' }))
    }
    const ended = await page()
    assert.deepEqual(listed(ended), [], 'nothing is left to refund there')
    assert.deepEqual((await inFinance()).filter(s => !shown(ended).includes(s)), [])

    const plain = new Map<string, any>(ended.payments.map((p: any) => [p.id, p]))
    for (const [what, id, standingNow] of [
      ['a free item they ordered', sticker, ['succeeded', true, false]],
      ['an imported place since refunded', imported, ['refunded', false, false]],
      ['a gifted place taken back', given, ['refunded', false, true]],
      ['a free place cancelled', cancelled, ['succeeded', true, false]],
      ['an imported place they missed', noShow, ['succeeded', false, false]],
      ['a corporate package at S$0', team!.id, ['succeeded', true, false]],
    ] as const) {
      const row = plain.get(id)
      assert.ok(row, `${what} is not on the page`)
      assert.deepEqual([row.status, row.free, row.gift], standingNow, what)
      assert.equal(row.sale_refund, null, `${what} offers a Refund`)
      if (row.status === 'refunded') assert.ok(row.refunded_at, what)

      await ok(setProcessor(row.processed_by.sale, leaver.row.id))
      const now = (await page()).payments.find((p: any) => p.id === id).processed_by
      assert.equal(now.name, `Leaver ${run}`, what)
    }
    const { rows } = await ledger({ ...month.period, processed_by: leaver.row.id })
    const inLedger = (id: string) => rows.some((r: any) => r.kind !== 'refund' && r.id === id)
    assert.deepEqual(
      Object.entries({ sticker, imported, given, cancelled, noShow, team: team!.id }).filter(([, id]) => !inLedger(id)).map(([what]) => what),
      [],
    )
    // The member's own lists read nothing of this.
    assert.equal((await ok(call(who.headers, 'GET', '/me/merch-orders'))).orders.length, 2)
  })

  test('FIN-126 a sale that only its payment stands for stays on the page however many payments came after, refunded or not', async () => {
    const month = aMonth()
    const who = await member()
    const old: string[] = []
    for (const kind of ['merch', 'workshop'] as const) {
      const [sale] = await harness.db
        .insert(schema.purchases)
        .values({ tenantId: one.id, clientId: who.clientId, kind, totalSgd: '45.00', amountPaidSgd: '0.00', status: 'refunded', createdAt: month.on(1), settledAt: month.on(1) })
        .returning({ id: schema.purchases.id })
      await harness.db.insert(schema.stripePayments).values({
        tenantId: one.id, clientId: who.clientId, purchaseId: sale!.id, paymentIntentId: `pi_${randomUUID()}`, kind, provider: 'stripe',
        amountSgd: '45.00', status: 'refunded', refundedAt: month.on(2), createdAt: month.on(1),
      })
      old.push(sale!.id)
    }
    for (let i = 0; i < 50; i++) await bought(who, month.on(3), '10.00', 'stripe')
    const { payments } = await ok(call(admin.headers, 'GET', `/portal/admin/clients/${who.clientId}`))
    const rows = payments.filter((p: any) => old.includes(p.processed_by.sale.id))
    assert.deepEqual(rows.map((p: any) => [p.kind, p.sale_refund]).sort(), [['merch', null], ['workshop', null]])
    assert.equal(payments.length, 52)
  })

  test('FIN-128 saving whoever already sold a sale changes nothing and files nothing, and changes made at once are each filed from what they replaced', async () => {
    const month = aMonth()
    const who = await member()
    const own = { of: 'purchase', id: (await bought(who, month.on(1), '100.00', 'stripe')).purchaseId }
    const stored = async () => {
      const [row] = await harness.db.select().from(schema.purchases).where(eq(schema.purchases.id, own.id))
      return [row!.processedBy, row!.processedByStaffId]
    }
    const answer = await ok(setProcessor(own, 'customer'))
    assert.equal(answer.processed_by.by, 'customer')
    assert.deepEqual(await stored(), [null, null], 'it was theirs already')
    await ok(setProcessor(own, seller.row.id))
    await ok(setProcessor(own, seller.row.id))
    assert.deepEqual(await changesOf(own), [[admin.row.id, 'customer', seller.row.id]])

    const picks = [leaver.row.id, 'customer', admin.row.id]
    await Promise.all(picks.map(p => ok(setProcessor(own, p))))
    // One unbroken chain from where it was to where it is, whatever order they landed in.
    const left = (await changesOf(own)).slice(1)
    assert.equal(left.length, picks.length)
    let at: string = seller.row.id
    while (left.length > 0) {
      const next = left.findIndex(([, from, to]) => from === at && from !== to)
      assert.notEqual(next, -1, `no change recorded from ${at}: ${JSON.stringify(left)}`)
      at = left.splice(next, 1)[0]![2]
    }
    const [by, staffId] = await stored()
    assert.equal(at, by === 'customer' ? 'customer' : staffId)
  })

  test('FIN-124 while a release goes out, a sale recorded before it is answered as added when a portal that does not ask sends it again', async () => {
    const who = await member()
    for (const what of sales()) {
      const request_id = randomUUID()
      const first = await ok(sell(who, what, { request_id, processed_by: 'customer' }), 201)
      // As the release before this one left its entry: with nothing of who processed it.
      const [entry] = await harness.db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.targetId, Object.values(first)[0] as string),
            inArray(schema.auditLog.action, ['package_added', 'merch_sold', 'workshop_place_added']),
          ),
        )
      const { processedBy: _, ...payload } = entry!.payload as Record<string, unknown>
      await harness.db.update(schema.auditLog).set({ payload }).where(eq(schema.auditLog.id, entry!.id))

      assert.deepEqual(await ok(sell(who, what, { request_id }), 201), first, what[0])
    }
  })
})
