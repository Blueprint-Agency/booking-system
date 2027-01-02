import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq, inArray } from 'drizzle-orm'
import { integrationTestsEnabled, inTenantContext, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { giveFreePackage } from './free-package'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import type { StripeFake } from './stripe-fake'

/**
 * A package an admin adds from the member's page, over HTTP: at the price they
 * type, paid by card, by PayNow or as a gift. It is a sale, so what is checked is
 * what a sale leaves behind: the Purchase, the payment, the Receipt and its
 * email, the Finance line, and a Refund that puts it all back.
 *
 * Stripe is the in-process fake, and nothing here may call it: the studio took
 * the money itself.
 */
describe('a package staff add, as a sale', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  const run = Date.now().toString(36)
  const NAME = `staff-sale-${run}`

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let fake!: StripeFake
  let finance!: typeof import('../services/finance/list')
  let directory!: typeof import('../services/clients/manage')
  let entitlements!: typeof import('../services/packages/entitlements')
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let adminAtTwo!: Staff
  let instructor!: Staff
  let locationId!: string
  let otherLocationId!: string
  let bundleId!: string
  let trialId!: string
  let unlimitedId!: string
  let archivedId!: string
  let ptId!: string
  let boundPtId!: string

  type Reply = { status: number; text: string; body: Record<string, any> }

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
  const member = async (): Promise<string> =>
    (await fixtures.memberAt(one, admin.headers, fixtures.at(`member-${++members}`))).clientId

  const add = (clientId: string, over: Record<string, unknown> = {}, by: Staff = admin) =>
    call(by.headers, 'POST', `/portal/admin/clients/${clientId}/packages`, {
      request_id: randomUUID(),
      package_kind: 'class',
      package_id: bundleId,
      price_sgd: '180.00',
      // What the form shows: the price, unless a test adds an Add-On on top.
      total_sgd: over.price_sgd ?? '180.00',
      payment_method: 'card',
      processed_by: 'customer',
      ...over,
    })
  const gift = (clientId: string, over: Record<string, unknown> = {}) =>
    add(clientId, { price_sgd: '0', payment_method: 'gift', note: 'Prize winner', ...over })
  const added = async (reply: Promise<Reply>): Promise<string> => {
    const { status, text, body } = await reply
    assert.equal(status, 201, text)
    return body.client_package_id
  }
  const refused = async (reply: Promise<Reply>, status: number, error: string) => {
    const res = await reply
    assert.deepEqual([res.status, res.body.error], [status, error], res.text)
  }

  const refund = (clientId: string, id: string) =>
    call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/packages/${id}/refund`, { reason: 'Wrong customer' })
  const profileOf = async (clientId: string) => (await call(admin.headers, 'GET', `/portal/admin/clients/${clientId}`)).body

  const row = async (id: string) =>
    (await harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.id, id)))[0]!
  const packagesOf = (clientId: string) =>
    harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.clientId, clientId))
  const purchasesOf = (clientId: string) =>
    harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, clientId))
  const paymentsOf = (clientId: string) =>
    harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientId, clientId))
  const receiptsOf = (clientId: string) =>
    harness.db.select().from(schema.receipts).where(eq(schema.receipts.clientId, clientId))
  const mailTo = async (clientId: string) =>
    (await harness.db.select().from(schema.emailLog).where(eq(schema.emailLog.recipientUserId, clientId))).filter(m =>
      ['package_purchase_confirmed', 'trial_pass_confirmed', 'purchase_refunded'].includes(m.templateSlug!),
    )
  const financeRow = async (id: string, methods?: Array<'card' | 'paynow' | 'gift' | 'cash'>) => {
    const { rows } = await finance.getFinance(one.id, {
      from: new Date(Date.now() - 3_600_000),
      to: new Date(Date.now() + 3_600_000),
      ...(methods ? { methods } : {}),
    })
    return rows.find(r => r.id === id && r.kind === 'purchase')
  }
  /** Whether the Trials filter lists the member, and whether a trial is used, or open, to them. */
  const trialFacts = async (clientId: string) => {
    const { rows } = await directory.listClientsPage(one.id, { filter: 'trials', page: 1, pageSize: 1000 })
    const { trialUsed, trialEligible } = await entitlements.getClientEntitlements(one.id, clientId)
    return [rows.some(r => r.id === clientId), trialUsed, trialEligible]
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    finance = inTenantContext(await import('../services/finance/list'))
    directory = inTenantContext(await import('../services/clients/manage'))
    entitlements = inTenantContext(await import('../services/packages/entitlements'))
    fixtures = memberFixtures(harness, schema, `${NAME}.test`)
    fake = (await import('./stripe-fake')).installStripeFake()
    one = harness.tenants.one
    two = harness.tenants.two
    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    adminAtTwo = await fixtures.staffAt(two, fixtures.at('admin-two'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
    await harness.db
      .insert(schema.instructors)
      .values({ tenantId: one.id, staffUserId: instructor.row.id, permissions: ['schedule_classes', 'take_pt_bookings', 'manage_rosters'] })
      .onConflictDoNothing()

    const locationOf = async (tenant: Tenant) =>
      (await harness.db.select().from(schema.locations).where(eq(schema.locations.tenantId, tenant.id)))[0]!.id
    locationId = await locationOf(one)
    otherLocationId = await locationOf(two)

    const bundle = { tenantId: one.id, kind: 'credit_bundle' as const, credits: 5, validityDays: 30 }
    const made = await harness.db
      .insert(schema.classPackages)
      .values([
        { ...bundle, name: `${NAME} pack`, priceSgd: '180.00' },
        { ...bundle, name: `${NAME} trial`, isTrial: true, credits: 1, priceSgd: '20.00' },
        { ...bundle, name: `${NAME} old pack`, status: 'archived' as const, priceSgd: '90.00' },
        { tenantId: one.id, name: `${NAME} unlimited`, kind: 'unlimited' as const, durationMonths: 2, priceSgd: '300.00' },
      ])
      .returning({ id: schema.classPackages.id, name: schema.classPackages.name })
    const idOf = (name: string) => made.find(p => p.name === `${NAME} ${name}`)!.id
    bundleId = idOf('pack')
    trialId = idOf('trial')
    archivedId = idOf('old pack')
    unlimitedId = idOf('unlimited')
    const pt = { tenantId: one.id, sessionType: '1on1' as const, numSessions: 2, validityDays: 60, priceSgd: '500.00' }
    const madePt = await harness.db
      .insert(schema.ptPackages)
      .values([
        { ...pt, name: `${NAME} pt` },
        { ...pt, name: `${NAME} pt bound`, instructorBound: true },
      ])
      .returning({ id: schema.ptPackages.id, name: schema.ptPackages.name })
    ptId = madePt.find(p => p.name === `${NAME} pt`)!.id
    boundPtId = madePt.find(p => p.name === `${NAME} pt bound`)!.id
  })

  after(async () => {
    if (!harness) return
    try {
      assert.deepEqual(fake.calls, [], 'a package staff added reached Stripe')
    } finally {
      fake.restore()
      await fixtures.cleanup()
      await harness.db
        .delete(schema.classPackages)
        .where(inArray(schema.classPackages.id, [bundleId, trialId, archivedId, unlimitedId]))
      await harness.db.delete(schema.ptPackages).where(inArray(schema.ptPackages.id, [ptId, boundPtId]))
      await harness.close()
    }
  })

  test('PKG-92 NTF-06 a package added as paid by card or PayNow is a settled sale: Purchase, payment, Receipt, email and Finance line', async () => {
    for (const [method, label] of [
      ['card', 'Card'],
      ['paynow', 'PayNow'],
    ] as const) {
      const clientId = await member()
      const id = await added(add(clientId, { payment_method: method }))

      const pkg = await row(id)
      assert.deepEqual(
        [pkg.amountPaidSgd, pkg.listPriceSgd, pkg.complimentary, pkg.creditsOrSessionsRemaining, pkg.expiresAt],
        ['180.00', '180.00', false, 5, null],
      )
      const [sale, ...more] = await purchasesOf(clientId)
      assert.deepEqual(more, [])
      assert.deepEqual([sale!.id, sale!.status, sale!.totalSgd, sale!.amountPaidSgd], [pkg.purchaseId, 'paid', '180.00', '180.00'])
      const [payment, ...others] = await paymentsOf(clientId)
      assert.deepEqual(others, [])
      assert.deepEqual(
        [payment!.provider, payment!.method, payment!.status, payment!.amountSgd, payment!.providerAccountId],
        ['manual', method, 'succeeded', '180.00', null],
      )
      const [receipt] = await receiptsOf(clientId)
      assert.deepEqual([receipt!.totalSgd, receipt!.discountSgd], ['180.00', '0.00'])
      assert.deepEqual((receipt!.payments as any[]).map(p => [p.method, p.amountSgd]), [[method, '180.00']])
      assert.deepEqual((await mailTo(clientId)).map(m => m.templateSlug), ['package_purchase_confirmed'])

      const line = await financeRow(id, [method])
      assert.ok(line, 'the Method filter finds it')
      assert.deepEqual([line.method_label, line.paid_sgd, line.complimentary], [label, 180, false])
    }
  })

  test('PKG-93 a different price needs a note: below the catalogue price reads as a discount, above it as the List Price', async () => {
    const clientId = await member()
    await refused(add(clientId, { price_sgd: '150' }), 400, 'reason_required')
    await refused(add(clientId, { price_sgd: '150', note: '   ' }), 400, 'reason_required')
    assert.deepEqual(await purchasesOf(clientId), [], 'a refused sale records nothing')

    const cheaper = await row(await added(add(clientId, { price_sgd: '150', note: 'Loyal customer' })))
    assert.deepEqual([cheaper.amountPaidSgd, cheaper.listPriceSgd], ['150.00', '180.00'])
    const dearer = await row(await added(add(clientId, { price_sgd: '200.50', note: 'Includes a mat' })))
    assert.deepEqual([dearer.amountPaidSgd, dearer.listPriceSgd], ['200.50', '200.50'])

    const receipts = (await receiptsOf(clientId)).sort((a, b) => a.number - b.number)
    assert.deepEqual(
      receipts.map(r => [r.subtotalSgd, r.discountSgd, r.totalSgd]),
      [
        ['180.00', '30.00', '150.00'],
        ['200.50', '0.00', '200.50'],
      ],
    )
    assert.equal((await financeRow(cheaper.id))!.discount_sgd, 30)
    assert.equal((await financeRow(dearer.id))!.discount_sgd, 0, 'never a negative discount')

    const [audit] = await harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, cheaper.id), eq(schema.auditLog.action, 'package_added')))
    assert.equal(audit!.actorStaffId, admin.row.id)
    const { catalogueSgd, priceSgd, method, note } = audit!.payload as Record<string, string>
    assert.deepEqual([catalogueSgd, priceSgd, method, note], ['180.00', '150.00', 'card', 'Loyal customer'])
  })

  test('PKG-10 a gift is a S$0 sale with a note, a Receipt and an email, marked Gift and counted in no total', async () => {
    const clientId = await member()
    await refused(gift(clientId, { note: '' }), 400, 'reason_required')
    await refused(gift(clientId, { price_sgd: '10' }), 400, 'invalid_price')
    await refused(add(clientId, { price_sgd: '0', note: 'Free' }), 400, 'invalid_price')
    assert.deepEqual(await packagesOf(clientId), [])

    const totals = async () => (await finance.getFinance(one.id, {})).totals
    const before = await totals()
    assert.equal(typeof before.gross_sgd, 'number')
    const id = await added(gift(clientId))
    assert.deepEqual(await totals(), before, 'a gift moved a Finance total')

    const pkg = await row(id)
    assert.deepEqual([pkg.amountPaidSgd, pkg.listPriceSgd, pkg.complimentary], ['0.00', '180.00', true])
    const [sale] = await purchasesOf(clientId)
    assert.deepEqual([sale!.id, sale!.status, sale!.totalSgd], [pkg.purchaseId, 'paid', '0.00'])
    assert.deepEqual(await paymentsOf(clientId), [], 'nothing was paid')
    const [receipt] = await receiptsOf(clientId)
    assert.deepEqual([receipt!.subtotalSgd, receipt!.discountSgd, receipt!.totalSgd], ['180.00', '180.00', '0.00'])
    assert.equal((await mailTo(clientId)).length, 1)

    const line = await financeRow(id, ['gift'])
    assert.ok(line, 'the Method filter finds it')
    assert.deepEqual([line.method_label, line.paid_sgd, line.complimentary], ['Gift', 0, true])

    const [adjustment] = await harness.db
      .select()
      .from(schema.manualAdjustments)
      .where(eq(schema.manualAdjustments.clientPackageId, id))
    assert.deepEqual([adjustment!.delta, adjustment!.actedByStaffId], [0, admin.row.id])
    assert.match(adjustment!.reason, /as a gift: Prize winner/)
  })

  test('PKG-94 the same request sent twice, one after the other or at once, is one sale', async () => {
    for (const how of [{ payment_method: 'card' }, { payment_method: 'gift', price_sgd: '0', note: 'Prize' }]) {
      const clientId = await member()
      const request_id = randomUUID()
      const send = () => added(add(clientId, { ...how, request_id }))
      const ids = [...(await Promise.all([send(), send()])), await send()]
      assert.equal(new Set(ids).size, 1)
      assert.equal((await packagesOf(clientId)).length, 1)
      assert.equal((await purchasesOf(clientId)).length, 1)
      assert.equal((await receiptsOf(clientId)).length, 1)
      assert.equal((await mailTo(clientId)).length, 1)

      await refused(add(await member(), { ...how, request_id }), 409, 'conflict')
    }
  })

  test('PKG-102 a request sent again after the form was changed is refused, saying what was added', async () => {
    const clientId = await member()
    const request_id = randomUUID()
    const id = await added(add(clientId, { request_id }))
    for (const change of [
      { price_sgd: '150', note: 'Loyal customer' },
      { note: 'Paid at the desk' },
      { payment_method: 'paynow' },
      { package_id: unlimitedId, price_sgd: '300', location_id: locationId },
    ]) {
      const again = await add(clientId, { request_id, ...change })
      assert.deepEqual([again.status, again.body.error], [409, 'conflict'], again.text)
      assert.match(again.body.message, /already added, at S\$180\.00/)
    }
    assert.deepEqual((await packagesOf(clientId)).map(p => [p.id, p.amountPaidSgd]), [[id, '180.00']])
    assert.equal((await purchasesOf(clientId)).length, 1)
    assert.equal(await added(add(clientId, { request_id })), id, 'the same request is still answered')
  })

  test('PKG-95 the rules a checkout applies hold: on sale, a home studio of this studio, a bound instructor, one trial', async () => {
    const clientId = await member()
    await refused(add(clientId, { package_id: archivedId, price_sgd: '90' }), 400, 'class_package_not_active')
    await refused(add(clientId, { package_id: randomUUID() }), 404, 'class_package_not_found')

    const plan = { package_id: unlimitedId, price_sgd: '300' }
    await refused(add(clientId, plan), 400, 'unlimited_requires_location')
    await refused(add(clientId, { ...plan, location_id: otherLocationId }), 404, 'location_not_found')
    assert.equal((await row(await added(add(clientId, { ...plan, location_id: locationId })))).locationId, locationId)

    const pt = { package_kind: 'pt', price_sgd: '500' }
    await refused(add(clientId, { ...pt, package_id: boundPtId }), 400, 'pt_bound_requires_instructor')
    const bound = await row(await added(add(clientId, { ...pt, package_id: boundPtId, instructor_id: instructor.row.id })))
    assert.equal(bound.boundInstructorId, instructor.row.id)
    assert.equal((await row(await added(add(clientId, { ...pt, package_id: ptId })))).creditsOrSessionsRemaining, 2)

    const trial = { package_id: trialId, price_sgd: '20' }
    const guest = await member()
    await added(add(guest, trial))
    await refused(add(guest, trial), 409, 'trial_already_used')
    assert.equal((await purchasesOf(guest)).length, 1, 'the refused trial left no sale behind')
    assert.equal((await receiptsOf(guest)).length, 1)
  })

  test('PKG-143 staff bind a PT package only to an active instructor who may manage PT sessions, as they sell it and after; one already bound stays bound when switched off', async () => {
    const quiet = await fixtures.staffAt(one, fixtures.at('quiet-instructor'), 'instructor')
    const promoted = await fixtures.staffAt(one, fixtures.at('promoted'), 'admin')
    await harness.db.insert(schema.instructors).values([
      { tenantId: one.id, staffUserId: quiet.row.id, permissions: ['take_pt_bookings'] },
      { tenantId: one.id, staffUserId: promoted.row.id, permissions: ['take_pt_bookings'] },
    ])
    const clientId = await member()
    const pt = { package_kind: 'pt', price_sgd: '500', package_id: boundPtId }
    await refused(add(clientId, { ...pt, instructor_id: promoted.row.id }), 400, 'instructor_not_active')
    const sold = await added(add(clientId, { ...pt, instructor_id: quiet.row.id }))

    await harness.db
      .update(schema.instructors)
      .set({ permissions: ['schedule_classes', 'manage_rosters'] })
      .where(eq(schema.instructors.staffUserId, quiet.row.id))
    assert.equal((await row(sold)).boundInstructorId, quiet.row.id)
    await refused(add(clientId, { ...pt, instructor_id: quiet.row.id }), 400, 'instructor_not_active')

    const bind = (id: string) =>
      call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/packages/${sold}/bound-instructor`, {
        instructor_id: id,
        reason: 'Changed coach',
      })
    const moved = await bind(instructor.row.id)
    assert.equal(moved.status, 200, moved.text)
    await refused(bind(quiet.row.id), 400, 'instructor_not_active')
    assert.equal((await row(sold)).boundInstructorId, instructor.row.id)
  })

  test('PKG-96 the Cross-Location Add-On is charged on top at the studio’s rate, and is free with a gift', async () => {
    const [policy] = await harness.db.select().from(schema.globalPolicy).where(eq(schema.globalPolicy.tenantId, one.id))
    const addOnCents = Math.round(Number(policy!.crossLocationRateSgd) * 100) * 2
    const plan = { package_id: unlimitedId, location_id: locationId, cross_location: true }
    const total = ((30000 + addOnCents) / 100).toFixed(2)

    const buyer = await member()
    // The form was opened before the rate changed, so what staff took is not what this comes to.
    const stale = await add(buyer, { ...plan, price_sgd: '300', total_sgd: '301.00' })
    assert.deepEqual([stale.status, stale.body.error], [409, 'conflict'], stale.text)
    assert.ok(stale.body.message.includes(`S$${total}`), stale.body.message)
    assert.deepEqual(await purchasesOf(buyer), [], 'a refused sale records nothing')

    const sold = await row(await added(add(buyer, { ...plan, price_sgd: '300', total_sgd: total })))
    assert.deepEqual([sold.amountPaidSgd, sold.crossLocationPaidSgd], ['300.00', (addOnCents / 100).toFixed(2)])
    assert.equal((await purchasesOf(buyer))[0]!.totalSgd, total)

    const winner = await member()
    const given = await row(await added(gift(winner, plan)))
    assert.deepEqual([given.amountPaidSgd, given.crossLocationPaidSgd], ['0.00', '0.00'])
    assert.equal((await receiptsOf(winner))[0]!.totalSgd, '0.00')
    await refused(add(winner, { cross_location: true }), 400, 'cross_location_requires_unlimited')
  })

  test('RFD-54 a Refund of a package staff added is recorded by hand: Voided, Receipt stamped, money out in Finance', async () => {
    const clientId = await member()
    const id = await added(add(clientId, { payment_method: 'card' }))
    const card = (await profileOf(clientId)).packages.find((p: any) => p.id === id)
    assert.deepEqual([card.refundable, card.refund_by_hand, card.refund_amount_sgd], [true, true, '180.00'])

    const done = await refund(clientId, id)
    assert.equal(done.status, 200, done.text)
    assert.deepEqual([done.body.complete, done.body.by_hand], [true, true])
    assert.equal((await row(id)).active, false)
    assert.equal((await purchasesOf(clientId))[0]!.status, 'refunded')
    assert.ok((await receiptsOf(clientId))[0]!.refundedAt)
    assert.equal((await financeRow(id))!.refunded, true)
    await refused(refund(clientId, id), 409, 'already_refunded')
  })

  test('RFD-55 a gift is taken back by the same Refund: Voided, its Receipt kept and stamped, and the member told without the word refund', async () => {
    const refundRows = async () => (await finance.getFinance(one.id, { types: ['refund'] })).rows.length
    const before = await refundRows()
    const clientId = await member()
    const id = await added(gift(clientId))
    const card = (await profileOf(clientId)).packages.find((p: any) => p.id === id)
    assert.deepEqual([card.refundable, card.refund_by_hand, card.refund_amount_sgd], [true, false, '0.00'])

    await refused(
      call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/packages/${id}/remove`, { reason: 'x' }),
      400,
      'not_complimentary',
    )
    const [first, second] = await Promise.all([refund(clientId, id), refund(clientId, id)])
    assert.deepEqual([first.status, second.status].sort(), [200, 409], `${first.text} ${second.text}`)

    assert.equal((await row(id)).active, false, 'Voided, not deleted')
    assert.ok((await receiptsOf(clientId))[0]!.refundedAt)
    const line = await financeRow(id)
    assert.deepEqual([line!.refunded, line!.complimentary], [true, true])
    assert.equal(await refundRows(), before, 'no money went out')

    const told = (await mailTo(clientId)).filter(m => m.templateSlug === 'purchase_refunded')
    assert.equal(told.length, 1)
    assert.match(told[0]!.bodyRendered, /has taken back this free package/)
    assert.doesNotMatch(told[0]!.bodyRendered, /refunded/i)
  })

  test('PKG-97 a trial staff added by mistake and took back unused can be added again', async () => {
    for (const make of [
      (who: string) => gift(who, { package_id: trialId }),
      (who: string) => add(who, { package_id: trialId, price_sgd: '20' }),
    ]) {
      const clientId = await member()
      const id = await added(make(clientId))
      assert.equal((await refund(clientId, id)).status, 200)
      assert.deepEqual(await trialFacts(clientId), [false, false, true], 'it is nobody’s trial')
      await added(make(clientId))
      assert.deepEqual(await trialFacts(clientId), [true, true, false])
      await refused(make(clientId), 409, 'trial_already_used')
    }
  })

  test('PKG-103 a trial staff took back after it was used is still the member’s one trial', async () => {
    const hour = 3_600_000
    const past = { starts_at: new Date(Date.now() - 2 * hour).toISOString(), ends_at: new Date(Date.now() - hour).toISOString() }
    const booking = async (clientId: string, id: string, over: Record<string, unknown>) =>
      fixtures.insertRow('bookings', one.id, {
        class_id: (await fixtures.insertRow('classes', one.id, past)).id,
        client_id: clientId,
        client_package_id: id,
        ...over,
      })
    const uses: Record<string, (clientId: string, id: string) => Promise<unknown>> = {
      'came to a class': (clientId, id) => booking(clientId, id, { state: 'confirmed', check_in_state: 'attended' }),
      'missed a class': (clientId, id) => booking(clientId, id, { state: 'no_show', check_in_state: 'no_show' }),
      'a class ran and nobody marked it': (clientId, id) =>
        booking(clientId, id, { state: 'confirmed', check_in_state: 'pending' }),
      'a late cancel kept the credit': (clientId, id) =>
        harness.db
          .insert(schema.creditMovements)
          .values({ tenantId: one.id, clientId, clientPackageId: id, cause: 'kept', actor: 'member', delta: 0, balanceAfter: 0 }),
    }
    for (const [how, use] of Object.entries(uses)) {
      const clientId = await member()
      const id = await added(gift(clientId, { package_id: trialId }))
      await use(clientId, id)
      const back = await refund(clientId, id)
      assert.equal(back.status, 200, back.text)
      assert.deepEqual(await trialFacts(clientId), [true, true, false], how)
      await refused(gift(clientId, { package_id: trialId }), 409, 'trial_already_used')
    }
  })

  test('PKG-98 only an admin of the member’s own studio can add a package, and not to a blocked member', async () => {
    const clientId = await member()
    await refused(add(clientId, {}, adminAtTwo), 404, 'client_not_found')
    assert.equal((await add(clientId, {}, instructor)).status, 403)
    await harness.db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, clientId))
    await refused(add(clientId), 409, 'client_blocked')
    assert.deepEqual(await packagesOf(clientId), [])
  })

  test('PKG-99 a free package with no sale behind it is still Removed, not refunded', async () => {
    const clientId = await member()
    const id = await giveFreePackage(one.id, { clientId, packageKind: 'class', packageId: bundleId })
    const card = (await profileOf(clientId)).packages.find((p: any) => p.id === id)
    assert.deepEqual([card.refundable, card.complimentary, card.purchase_id], [false, true, null])
    await refused(refund(clientId, id), 400, 'purchase_not_refundable')
    const removed = await call(admin.headers, 'POST', `/portal/admin/clients/${clientId}/packages/${id}/remove`, { reason: 'Mistake' })
    assert.equal(removed.status, 200, removed.text)
    assert.deepEqual(await packagesOf(clientId), [])
  })
})
