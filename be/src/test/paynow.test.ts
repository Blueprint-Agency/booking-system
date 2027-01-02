import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'
import { billed } from './billing-details-fixture'
import { memberFixtures, type Staff, type Tenant } from './member-fixtures'
import type { StripeFake } from './stripe-fake'
import { withEnv } from './with-env'

const PUBLIC_HOST = 'https://paynow.cdn.test'

/**
 * PayNow paid straight to the studio's own QR, over HTTP: the member is shown
 * the QR and says they paid, staff confirm the money arrived, and only then is
 * anything recorded or granted.
 *
 * Stripe is the in-process fake with **no account** for either studio, so any
 * call to it would be refused: PayNow needs none. Storage is faked in memory.
 */
describe('PayNow paid to the studio over HTTP', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  withEnv({
    R2_BUCKET_NAME: 'paynow-test-bucket',
    R2_ACCOUNT_ID: 'paynow-test-account',
    R2_ACCESS_KEY_ID: 'paynow-test-key',
    R2_SECRET_ACCESS_KEY: 'paynow-test-secret',
    R2_PUBLIC_URL: PUBLIC_HOST,
  })

  const run = Date.now().toString(36)
  const DOMAIN = `paynow-${run}.test`

  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let fixtures!: ReturnType<typeof memberFixtures>
  let fake!: StripeFake
  let one!: Tenant
  let two!: Tenant
  let admin!: Staff
  let adminAtTwo!: Staff
  let instructor!: Staff
  let bundleId!: string
  let restoreStorage: () => void = () => {}

  type Member = { clientId: string; headers: Record<string, string> }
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

  const uploadQr = async (by: Staff, type = 'image/png'): Promise<Reply> => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'qr.png', { type }))
    const res = await harness.app.request('/api/v1/portal/admin/paynow/settings/qr', {
      method: 'POST',
      headers: by.headers,
      body: form,
    })
    const text = await res.text()
    return { status: res.status, text, body: JSON.parse(text) }
  }

  const saveSettings = (by: Staff, over: Record<string, unknown> = {}) =>
    call(by.headers, 'PUT', '/portal/admin/paynow/settings', {
      enabled: true,
      whatsapp_number: '+65 8000 0001',
      whatsapp_message: 'Paid {price} for {package}, from {name}',
      ...over,
    })

  let members = 0
  const member = async (tenant: Tenant = one, by: Staff = admin): Promise<Member> => {
    const made = await fixtures.memberAt(tenant, by.headers, fixtures.at(`member-${++members}`))
    return { clientId: made.clientId, headers: made.headers }
  }

  const checkout = async (who: Member, kind: string, body: Record<string, unknown>) =>
    call(who.headers, 'POST', `/me/checkout/${kind}`, await billed(harness.app, who.headers, { payment_method: 'paynow', ...body }))

  const buyBundle = async (who: Member, over: Record<string, unknown> = {}): Promise<string> => {
    const res = await checkout(who, 'package', { package_kind: 'class', package_id: bundleId, ...over })
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.outcome, 'paynow')
    return res.body.paynow_payment_id
  }

  const submit = (who: Member, id: string) => call(who.headers, 'POST', `/me/paynow/${id}/submit`)
  const cancel = (who: Member, id: string) => call(who.headers, 'POST', `/me/paynow/${id}/cancel`)
  const confirm = (id: string, by: Staff = admin) => call(by.headers, 'POST', `/portal/admin/paynow/payments/${id}/confirm`)
  const reject = (id: string, reason = 'No such payment') =>
    call(admin.headers, 'POST', `/portal/admin/paynow/payments/${id}/reject`, { reason })
  const undo = (id: string, by: Staff = admin) => call(by.headers, 'POST', `/portal/admin/paynow/payments/${id}/undo`)
  const pendingIds = async (by: Staff = admin): Promise<string[]> =>
    (await call(by.headers, 'GET', '/portal/admin/paynow/payments')).body.pending.map((p: { id: string }) => p.id)

  const packagesOf = (who: Member) =>
    harness.db.select().from(schema.clientPackages).where(eq(schema.clientPackages.clientId, who.clientId))
  const paymentsOf = (who: Member) =>
    harness.db.select().from(schema.stripePayments).where(eq(schema.stripePayments.clientId, who.clientId))
  const purchasesOf = (who: Member) =>
    harness.db.select().from(schema.purchases).where(eq(schema.purchases.clientId, who.clientId))
  const receiptsOf = (who: Member) =>
    harness.db.select().from(schema.receipts).where(eq(schema.receipts.clientId, who.clientId))

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    fixtures = memberFixtures(harness, schema, DOMAIN)
    one = harness.tenants.one
    two = harness.tenants.two
    fake = (await import('./stripe-fake')).installStripeFake()

    const r2Module = await import('../lib/r2')
    const originalSend = r2Module.r2.send
    r2Module.r2.send = (async () => ({})) as unknown as typeof r2Module.r2.send
    restoreStorage = () => {
      r2Module.r2.send = originalSend
    }

    admin = await fixtures.staffAt(one, fixtures.at('admin'), 'admin')
    adminAtTwo = await fixtures.staffAt(two, fixtures.at('admin-two'), 'admin')
    instructor = await fixtures.staffAt(one, fixtures.at('instructor'), 'instructor')
    const [bundle] = await harness.db
      .insert(schema.classPackages)
      .values({ tenantId: one.id, name: `PayNow pack ${run}`, kind: 'credit_bundle', credits: 5, validityDays: 30, priceSgd: '180.00' })
      .returning({ id: schema.classPackages.id })
    bundleId = bundle!.id
  })

  after(async () => {
    restoreStorage()
    fake?.restore()
    if (!harness) return
    for (const tenant of [one, two]) {
      await harness.db.delete(schema.tenantPaynowSettings).where(eq(schema.tenantPaynowSettings.tenantId, tenant.id))
    }
    await fixtures.cleanup()
    await harness.db.delete(schema.classPackages).where(eq(schema.classPackages.id, bundleId))
    await harness.close()
  })

  test('PAY-87 PayNow is off until the studio turns it on, and cannot be turned on without a QR and a WhatsApp number', async () => {
    const mia = await member()
    const options = async () => (await call(mia.headers, 'GET', '/me/checkout/options')).body.paynow

    assert.deepEqual(await options(), { enabled: false })
    const early = await checkout(mia, 'package', { package_kind: 'class', package_id: bundleId })
    assert.equal(early.status, 409, early.text)
    assert.equal(early.body.error, 'paynow_not_available')
    assert.deepEqual(await purchasesOf(mia), [], 'a refused checkout opens nothing')

    const noQr = await saveSettings(admin)
    assert.equal(noQr.status, 400, noQr.text)
    assert.equal(noQr.body.error, 'paynow_incomplete')

    const wrongType = await uploadQr(admin, 'application/pdf')
    assert.equal(wrongType.body.error, 'image_type_not_allowed', wrongType.text)
    const uploaded = await uploadQr(admin)
    assert.equal(uploaded.status, 200, uploaded.text)
    assert.match(uploaded.body.qr_url, new RegExp(`^${PUBLIC_HOST}/t/${one.id}/paynow/[0-9a-f-]{36}\\.png$`))
    assert.equal(uploaded.body.enabled, false, 'uploading a QR does not turn PayNow on')

    const noNumber = await saveSettings(admin, { whatsapp_number: null })
    assert.equal(noNumber.body.error, 'paynow_incomplete', noNumber.text)

    const on = await saveSettings(admin)
    assert.equal(on.status, 200, on.text)
    assert.equal(on.body.whatsapp_number, '6580000001')
    assert.deepEqual(await options(), { enabled: true })

    // The other studio is untouched by any of it.
    const theirs = await call(adminAtTwo.headers, 'GET', '/portal/admin/paynow/settings')
    assert.equal(theirs.body.enabled, false)
    assert.equal(theirs.body.qr_url, null)

    const off = await saveSettings(admin, { enabled: false })
    assert.equal(off.body.enabled, false)
    assert.deepEqual(await options(), { enabled: false })
    assert.equal((await saveSettings(admin)).status, 200)
  })

  test('PAY-89 choosing PayNow shows the studio’s QR and the price, and saying "paid" grants nothing until staff confirm', async () => {
    const mia = await member()

    const id = await buyBundle(mia)

    const page = await call(mia.headers, 'GET', `/me/paynow/${id}`)
    assert.equal(page.body.status, 'awaiting')
    assert.equal(page.body.amount_sgd, '180.00')
    assert.ok(page.body.qr_url.startsWith(PUBLIC_HOST))
    assert.ok(!(await pendingIds()).includes(id), 'staff are not shown a payment the member has not made')

    const sent = await submit(mia, id)
    assert.equal(sent.status, 200, sent.text)
    assert.equal(sent.body.status, 'submitted')
    assert.equal(sent.body.qr_url, null, 'a paid QR is not shown to be paid again')
    assert.deepEqual(sent.body.whatsapp, {
      number: '6580000001',
      message: `Paid S$180.00 for PayNow pack ${run}, from Ada Lovelace`,
    })
    assert.equal((await submit(mia, id)).status, 200, 'a second tap finds it done')

    assert.deepEqual(await packagesOf(mia), [], 'no package yet')
    assert.deepEqual(await paymentsOf(mia), [], 'no money recorded yet')
    assert.deepEqual(await receiptsOf(mia), [])
    assert.equal((await purchasesOf(mia))[0]!.status, 'open')

    // In front of staff: the page, the bell and the member's own profile.
    assert.ok((await pendingIds()).includes(id))
    const bell = await call(admin.headers, 'GET', '/portal/attention')
    const item = bell.body.needs_action.groups.flatMap((g: any) => g.items).find((i: any) => i.id === `paynow_pending:${id}`)
    assert.equal(item?.href, `/admin/paynow?payment=${id}`)
    assert.equal(item.title, 'PayNow to confirm: Ada Lovelace')
    assert.equal(item.detail, `S$180 · PayNow pack ${run}`)
    const summary = await call(admin.headers, 'GET', '/portal/attention/summary')
    assert.ok(summary.body.by_group.paynow >= 1)
    const profile = await call(admin.headers, 'GET', `/portal/admin/clients/${mia.clientId}`)
    assert.deepEqual(profile.body.paynow_pending.map((p: any) => p.id), [id])

    assert.deepEqual(fake.calls, [], 'Stripe was never asked for anything')
  })

  test('PAY-90 staff confirming records the payment as PayNow, grants the package and issues its Receipt, once', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)

    const done = await confirm(id)
    assert.equal(done.status, 200, done.text)

    const packages = await packagesOf(mia)
    assert.equal(packages.length, 1)
    assert.equal(packages[0]!.creditsOrSessionsRemaining, 5)
    const [payment] = await paymentsOf(mia)
    assert.deepEqual(
      [payment!.provider, payment!.method, payment!.status, payment!.amountSgd, payment!.providerAccountId],
      ['paynow', 'paynow', 'succeeded', '180.00', null],
    )
    const [purchase] = await purchasesOf(mia)
    assert.deepEqual([purchase!.status, purchase!.amountPaidSgd], ['paid', '180.00'])
    const [receipt] = await receiptsOf(mia)
    assert.deepEqual(receipt!.payments.map(p => [p.method, p.amountSgd]), [['paynow', '180.00']])
    assert.ok(!(await pendingIds()).includes(id), 'it leaves the list')

    const [row] = await harness.db.select().from(schema.paynowPayments).where(eq(schema.paynowPayments.id, id))
    assert.deepEqual([row!.status, row!.decidedByStaffId], ['confirmed', admin.row.id])
    const audit = await harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, id), eq(schema.auditLog.action, 'paynow_payment_confirmed')))
    assert.equal(audit.length, 1, 'who confirmed it is on record')

    const again = await confirm(id)
    assert.equal(again.status, 409, again.text)
    assert.equal(again.body.error, 'paynow_payment_not_pending')
    assert.equal((await packagesOf(mia)).length, 1, 'a second press grants nothing more')
    assert.deepEqual(fake.calls, [])
  })

  test('PAY-134 what the payments to confirm come to is their sum, and what Finance says is waiting', async () => {
    const waiting = async () => {
      const page = (await call(admin.headers, 'GET', '/portal/admin/paynow/payments')).body
      const finance = (await call(admin.headers, 'GET', '/portal/admin/finance/attention')).body.paynow
      assert.equal(page.pending.length, finance.count)
      assert.equal(Number(page.pending_sgd), finance.amount_sgd)
      return Math.round(Number(page.pending_sgd) * 100)
    }
    const before = await waiting()
    const ona = await member()
    const id = await buyBundle(ona)
    assert.equal(await waiting(), before, 'not before they say they paid')
    await submit(ona, id)
    const { pending } = (await call(admin.headers, 'GET', '/portal/admin/paynow/payments')).body
    const row = pending.find((p: { id: string }) => p.id === id)
    assert.equal((await waiting()) - before, Math.round(Number(row.amount_sgd) * 100))
    assert.equal((await confirm(id)).status, 200)
    assert.equal(await waiting(), before, 'nor once it is confirmed')
  })

  test('PAY-90 two staff confirming at the same moment grant one package', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)

    const replies = await Promise.all([confirm(id), confirm(id)])

    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409])
    assert.equal((await packagesOf(mia)).length, 1)
    assert.equal((await paymentsOf(mia)).length, 1)
  })

  test('PAY-91 a payment staff cannot find is marked not received with a reason the member sees, and can still be confirmed later', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)

    const refused = await reject(id, 'Nothing arrived for S$180')
    assert.equal(refused.status, 200, refused.text)
    assert.deepEqual(await packagesOf(mia), [])
    assert.ok(!(await pendingIds()).includes(id))
    const [listed] = (await call(mia.headers, 'GET', '/me/paynow')).body.payments
    assert.deepEqual([listed.status, listed.reject_reason], ['rejected', 'Nothing arrived for S$180'])
    assert.equal((await submit(mia, id)).body.error, 'paynow_payment_not_pending')

    // The money turns up after all.
    assert.equal((await confirm(id)).status, 200)
    assert.equal((await packagesOf(mia)).length, 1)
  })

  test('NTF-65 a payment staff cannot find emails the member once, with the reason, the amount and a link to the payment on the studio\'s own app', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    const mailOf = () =>
      harness.db
        .select()
        .from(schema.emailLog)
        .where(and(eq(schema.emailLog.recipientUserId, mia.clientId), eq(schema.emailLog.templateSlug, 'paynow_payment_rejected')))
    assert.deepEqual(await mailOf(), [], 'nothing before staff decide')

    assert.equal((await reject(id, 'Nothing arrived for S$180')).status, 200)
    assert.equal((await reject(id, 'Again')).status, 409, 'a second rejection is refused')

    const logged = await mailOf()
    assert.deepEqual(logged.map(r => [r.tenantId, r.status, r.recipientUserKind]), [[one.id, 'sent', 'client']], 'one email, to the member')
    assert.match(logged[0]!.subjectRendered, /Your PayNow payment for .* was not found/)
    assert.ok(logged[0]!.bodyRendered.includes('Nothing arrived for S$180'), 'the reason staff gave')
    assert.ok(logged[0]!.bodyRendered.includes('S$180.00'), 'the amount')
    assert.ok(logged[0]!.bodyRendered.includes(`href="http://${one.slug}.localhost:3000/checkout/paynow/${id}"`), 'the payment page on the studio\'s app')
  })

  test('PAY-92 only the studio’s own admins confirm, only the member who is paying reads or submits, and an unsubmitted payment cannot be confirmed', async () => {
    const mia = await member()
    const other = await member()
    const id = await buyBundle(mia)

    assert.equal((await confirm(id)).body.error, 'paynow_payment_not_pending', 'the member has not said they paid')
    assert.equal((await call(other.headers, 'GET', `/me/paynow/${id}`)).status, 404)
    assert.equal((await submit(other, id)).status, 404)
    await submit(mia, id)

    assert.equal((await confirm(id, adminAtTwo)).status, 404, 'another studio’s admin finds nothing')
    assert.equal((await confirm(id, instructor)).status, 403)
    assert.equal((await call(instructor.headers, 'GET', '/portal/admin/paynow/settings')).status, 403)
    assert.ok(!(await pendingIds(adminAtTwo)).includes(id))
    assert.deepEqual(await packagesOf(mia), [])
  })

  test('PAY-93 refunding a package paid by PayNow asks Stripe for nothing, says the money goes back by hand, and ends the package', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    await confirm(id)
    const [pkg] = await packagesOf(mia)

    const profile = await call(admin.headers, 'GET', `/portal/admin/clients/${mia.clientId}`)
    assert.equal(profile.body.packages[0].refund_by_hand, true)
    const res = await call(admin.headers, 'POST', `/portal/admin/clients/${mia.clientId}/packages/${pkg!.id}/refund`, {
      reason: 'Changed their mind',
    })

    assert.equal(res.status, 200, res.text)
    assert.deepEqual([res.body.complete, res.body.by_hand], [true, true])
    assert.equal((await packagesOf(mia))[0]!.active, false)
    assert.equal((await purchasesOf(mia))[0]!.status, 'refunded')
    const [payment] = await paymentsOf(mia)
    assert.equal(payment!.status, 'refunded')
    assert.ok(payment!.refundedAt)
    assert.ok((await receiptsOf(mia))[0]!.refundedAt)
    assert.deepEqual(fake.calls, [])
  })

  test('PAY-93 merch paid by PayNow is recorded as an order, and its refund is recorded from the PayNow page', async () => {
    const mia = await member()
    const item = await fixtures.insertRow('merch', one.id, { title: `Mat ${run}`, price_sgd: '45.00' })
    const started = await checkout(mia, 'merch', { merch_id: item.id })
    assert.equal(started.body.outcome, 'paynow', started.text)
    const id = started.body.paynow_payment_id
    await submit(mia, id)
    assert.equal((await confirm(id)).status, 200)
    const orders = await call(mia.headers, 'GET', '/me/merch-orders')
    assert.deepEqual(orders.body.orders.map((o: { refunded: boolean }) => o.refunded), [false])

    const refund = () => call(admin.headers, 'POST', `/portal/admin/paynow/payments/${id}/refund`, { reason: 'Out of stock' })
    assert.equal((await refund()).status, 200)
    assert.equal((await purchasesOf(mia))[0]!.status, 'refunded')
    assert.equal((await refund()).body.error, 'already_refunded')
    const after = await call(mia.headers, 'GET', '/me/merch-orders')
    assert.deepEqual(after.body.orders.map((o: { refunded: boolean }) => o.refunded), [true], 'nothing left to collect')
  })

  test('PAY-113 a member may have five payments waiting on staff: a sixth is neither claimed nor opened until one of them is dealt with, and stays open to claim', async () => {
    const mia = await member()
    const ids: string[] = []
    for (let i = 0; i < 6; i++) ids.push(await buyBundle(mia))
    const answers = await Promise.all(ids.map(id => submit(mia, id)))
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 200, 200, 200, 200, 429], 'however close together')
    const sixth = ids[answers.findIndex(a => a.status === 429)]!
    const claimed = ids.find(id => id !== sixth)!
    const refused = await submit(mia, sixth)
    assert.equal(refused.body.error, 'too_many_requests', refused.text)
    assert.match(refused.body.message, /still checking 5/)
    assert.equal((await submit(mia, claimed)).status, 200, 'a second tap on one of the five still finds it done')

    const opened = (await purchasesOf(mia)).length
    const another = await checkout(mia, 'package', { package_kind: 'class', package_id: bundleId })
    assert.equal(another.status, 429, another.text)
    assert.equal((await purchasesOf(mia)).length, opened, 'nothing is opened')
    assert.equal((await submit(await member(), sixth)).status, 404, 'another member learns nothing of it')

    assert.equal((await confirm(claimed)).status, 200)
    assert.equal((await submit(mia, sixth)).status, 200)
  })

  test('PAY-94 a workshop that filled up while the payment waited is refused with what to do, and nothing is recorded', async () => {
    const mia = await member()
    const workshop = await fixtures.insertRow('workshops', one.id, { name: `Retreat day ${run}`, lifecycle: 'active' })
    const startsAt = new Date(Date.now() + 7 * 86_400_000)
    const day = await fixtures.insertRow('workshop_days', one.id, {
      workshop_id: workshop.id,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + 3_600_000).toISOString(),
      capacity_online: 1,
    })
    const tier = await fixtures.insertRow('workshop_tiers', one.id, {
      workshop_id: workshop.id,
      name: 'Full day',
      regular_price_sgd: '90.00',
    })
    await fixtures.insertRow('workshop_tier_days', one.id, { workshop_tier_id: tier.id, workshop_day_id: day.id })

    const started = await checkout(mia, 'workshop', { workshop_id: workshop.id, workshop_tier_id: tier.id })
    assert.equal(started.body.outcome, 'paynow', started.text)
    const id = started.body.paynow_payment_id
    await submit(mia, id)
    const other = await member()
    const taken = await fixtures.insertRow('bookings', one.id, {
      kind: 'workshop',
      class_id: null,
      client_id: other.clientId,
      workshop_id: workshop.id,
      workshop_tier_id: tier.id,
      state: 'confirmed',
      qr_token: randomUUID(),
      list_price_sgd: '90.00',
      amount_paid_sgd: '90.00',
    })

    const full = await confirm(id)
    assert.equal(full.status, 409, full.text)
    assert.equal(full.body.error, 'workshop_full')
    assert.match(full.body.message, /filled up since they paid/)
    assert.deepEqual(await paymentsOf(mia), [], 'nothing is recorded')
    assert.ok((await pendingIds()).includes(id), 'and it still waits for staff')

    await harness.db.update(schema.bookings).set({ state: 'cancelled' }).where(eq(schema.bookings.id, String(taken.id)))
    assert.equal((await confirm(id)).status, 200)
    const [payment] = await paymentsOf(mia)
    assert.deepEqual([payment!.status, payment!.method], ['succeeded', 'paynow'])
    const booked = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, mia.clientId))
    assert.deepEqual(booked.map(b => [b.kind, b.state]), [['workshop', 'confirmed']])
  })

  test('PAY-115 a PayNow payment for a workshop cancelled since is refused with what to do, and nothing is recorded', async () => {
    const mia = await member()
    const workshop = await fixtures.insertRow('workshops', one.id, { name: `Called off ${run}`, lifecycle: 'active' })
    const startsAt = new Date(Date.now() + 7 * 86_400_000)
    const day = await fixtures.insertRow('workshop_days', one.id, {
      workshop_id: workshop.id,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + 3_600_000).toISOString(),
      capacity_online: 5,
    })
    const tier = await fixtures.insertRow('workshop_tiers', one.id, {
      workshop_id: workshop.id,
      name: 'Full day',
      regular_price_sgd: '90.00',
    })
    await fixtures.insertRow('workshop_tier_days', one.id, { workshop_tier_id: tier.id, workshop_day_id: day.id })
    const started = await checkout(mia, 'workshop', { workshop_id: workshop.id, workshop_tier_id: tier.id })
    const id = started.body.paynow_payment_id
    assert.equal((await submit(mia, id)).status, 200)
    const cancelled = await call(admin.headers, 'POST', `/portal/admin/workshops/${workshop.id}/cancel`)
    assert.equal(cancelled.status, 200, cancelled.text)

    const late = await confirm(id)
    assert.equal(late.status, 409, late.text)
    assert.equal(late.body.error, 'workshop_not_active')
    assert.match(late.body.message, /cancelled since they paid.*send the money back/)
    assert.deepEqual(await paymentsOf(mia), [], 'nothing is recorded')
    assert.ok((await pendingIds()).includes(id), 'and it still waits for staff')
    const booked = await harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, mia.clientId))
    assert.deepEqual(booked, [])
  })

  test('PAY-95 a Promo Code on a PayNow payment is held while staff look, spent once confirmed, and free again if not received', async () => {
    const mia = await member()
    const code = `PN${run.toUpperCase()}`
    const promo = await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, max_redemptions: 1, applies_to_all: true })
    const redemption = async () => {
      const [row] = await harness.db
        .select()
        .from(schema.promoCodeRedemptions)
        .where(and(eq(schema.promoCodeRedemptions.promoCodeId, String(promo.id)), eq(schema.promoCodeRedemptions.clientId, mia.clientId)))
      return row!
    }

    const abandoned = await buyBundle(mia, { promo_code: code })
    const first = await buyBundle(mia, { promo_code: code })
    assert.equal((await submit(mia, abandoned)).body.error, 'paynow_payment_not_pending', 'one discount, one payment')
    await submit(mia, first)
    assert.ok((await redemption()).heldUntil.getTime() > Date.now() + 7 * 86_400_000, 'held past the half hour')
    const twice = await checkout(mia, 'package', { package_kind: 'class', package_id: bundleId, promo_code: code })
    assert.equal(twice.body.error, 'promo_code_invalid', twice.text)

    await reject(first)
    assert.ok((await redemption()).heldUntil.getTime() <= Date.now(), 'given back')
    const second = await buyBundle(mia, { promo_code: code })
    await submit(mia, second)
    assert.equal((await confirm(second)).status, 200)
    assert.equal((await redemption()).status, 'consumed')
    assert.equal((await paymentsOf(mia))[0]!.amountSgd, '90.00')
  })

  test('PRM-24 a member who has paid by PayNow reaches staff and keeps their price, though the code ran out after their hold lapsed', async () => {
    const mia = await member()
    const noa = await member()
    const code = `PL${run.toUpperCase()}`
    const promo = await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, max_redemptions: 1, applies_to_all: true })
    const heldBy = (who: Member) =>
      and(eq(schema.promoCodeRedemptions.promoCodeId, String(promo.id)), eq(schema.promoCodeRedemptions.clientId, who.clientId))
    const lapse = (who: Member) =>
      harness.db.update(schema.promoCodeRedemptions).set({ heldUntil: new Date(Date.now() - 60_000) }).where(heldBy(who))
    const heldUntil = async (who: Member) =>
      (await harness.db.select().from(schema.promoCodeRedemptions).where(heldBy(who)))[0]!.heldUntil.getTime()

    const mias = await buyBundle(mia, { promo_code: code })
    await lapse(mia)
    const noas = await buyBundle(noa, { promo_code: code })

    // "I've paid" comes after the money has left: refused here, staff would hold
    // money for a payment they cannot see.
    const late = await submit(mia, mias)
    assert.equal(late.status, 200, late.text)
    assert.ok((await pendingIds()).includes(mias), 'staff are asked to confirm it')
    assert.ok((await heldUntil(mia)) > Date.now() + 7 * 86_400_000, 'their place waits for staff')
    assert.equal((await submit(noa, noas)).status, 200)

    assert.equal((await confirm(mias)).status, 200)
    assert.equal((await confirm(noas)).status, 200)
    assert.equal((await packagesOf(mia)).length, 1)
    assert.equal((await packagesOf(noa)).length, 1)
  })

  test('PAY-103 a member takes back a payment they said they made by mistake, and staff can still confirm it if the money is there', async () => {
    const mia = await member()
    const other = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    assert.equal((await cancel(other, id)).status, 404, 'only the member who is paying')
    assert.ok((await pendingIds()).includes(id))

    const done = await cancel(mia, id)
    assert.equal(done.status, 200, done.text)
    assert.equal(done.body.status, 'cancelled')
    assert.equal((await cancel(mia, id)).status, 200, 'a second tap finds it done')

    assert.ok(!(await pendingIds()).includes(id), 'staff are no longer asked')
    assert.deepEqual((await call(mia.headers, 'GET', '/me/paynow')).body.payments, [])
    assert.equal((await submit(mia, id)).body.error, 'paynow_payment_not_pending')
    const tooLate = await reject(id)
    assert.equal(tooLate.status, 409, tooLate.text)
    assert.match(tooLate.body.message, /customer has cancelled/)
    assert.deepEqual(await packagesOf(mia), [])
    assert.deepEqual(await paymentsOf(mia), [])

    // They had paid after all: staff find it among the past payments.
    const { decided } = (await call(admin.headers, 'GET', '/portal/admin/paynow/payments')).body
    const listed = decided.find((p: { id: string }) => p.id === id)
    assert.deepEqual([listed?.status, listed?.decided_by_name], ['cancelled', null])
    assert.equal((await confirm(id)).status, 200)
    assert.equal((await packagesOf(mia)).length, 1)
    assert.equal((await cancel(mia, id)).body.error, 'paynow_payment_not_pending', 'a confirmed one stands')
    assert.equal((await packagesOf(mia)).length, 1)
  })

  test('PAY-104 cancelling a PayNow payment frees its Promo Code, and a checkout replaced before it was paid never reaches staff', async () => {
    const mia = await member()
    const noa = await member()
    const code = `PC${run.toUpperCase()}`
    await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, max_redemptions: 1, applies_to_all: true })

    const replaced = await buyBundle(mia, { promo_code: code })
    const id = await buyBundle(mia, { promo_code: code })
    await submit(mia, id)
    const taken = await checkout(noa, 'package', { package_kind: 'class', package_id: bundleId, promo_code: code })
    assert.equal(taken.body.error, 'promo_code_invalid', taken.text)

    assert.equal((await cancel(mia, id)).status, 200)
    await buyBundle(noa, { promo_code: code })

    const { decided } = (await call(admin.headers, 'GET', '/portal/admin/paynow/payments')).body
    const ids = decided.map((p: { id: string }) => p.id)
    assert.ok(ids.includes(id))
    assert.ok(!ids.includes(replaced))
    assert.equal((await confirm(replaced)).body.error, 'paynow_payment_not_pending')
  })

  test('PAY-108 a member cancels a payment they have not made, which frees its Promo Code and never reaches staff', async () => {
    const mia = await member()
    const noa = await member()
    const code = `PU${run.toUpperCase()}`
    await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, max_redemptions: 1, applies_to_all: true })

    const earlier = await buyBundle(mia, { promo_code: code })
    const id = await buyBundle(mia, { promo_code: code })
    const replaced = await call(mia.headers, 'GET', `/me/paynow/${earlier}`)
    assert.deepEqual([replaced.body.status, replaced.body.replaced], ['cancelled', true], 'the newer checkout ended it')
    const taken = await checkout(noa, 'package', { package_kind: 'class', package_id: bundleId, promo_code: code })
    assert.equal(taken.body.error, 'promo_code_invalid', taken.text)
    assert.equal((await cancel(noa, id)).status, 404, 'only the member who is paying')

    const done = await cancel(mia, id)
    assert.equal(done.status, 200, done.text)
    assert.deepEqual([done.body.status, done.body.replaced, done.body.submitted_at], ['cancelled', false, null])
    assert.equal(done.body.qr_url, null, 'there is nothing left to pay')
    assert.equal((await cancel(mia, id)).status, 200, 'a second tap finds it done')
    assert.deepEqual((await call(mia.headers, 'GET', '/me/paynow')).body.payments, [])
    assert.equal((await submit(mia, id)).body.error, 'paynow_payment_not_pending')

    await buyBundle(noa, { promo_code: code })
    const { pending, decided } = (await call(admin.headers, 'GET', '/portal/admin/paynow/payments')).body
    assert.ok(![...pending, ...decided].some((p: { id: string }) => p.id === id), 'staff were never asked about it')
    assert.equal((await confirm(id)).body.error, 'paynow_payment_not_pending')
    assert.deepEqual(await packagesOf(mia), [])
    assert.deepEqual(await paymentsOf(mia), [])
  })

  test('PAY-105 a cancelled or not received payment is confirmed at its discounted price only while its Promo Code is on no other sale', async () => {
    const mia = await member()
    const code = `PD${run.toUpperCase()}`
    const promo = await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, applies_to_all: true })
    const statusOf = async () => {
      const [row] = await harness.db
        .select()
        .from(schema.promoCodeRedemptions)
        .where(and(eq(schema.promoCodeRedemptions.promoCodeId, String(promo.id)), eq(schema.promoCodeRedemptions.clientId, mia.clientId)))
      return row!.status
    }

    const cancelled = await buyBundle(mia, { promo_code: code })
    await submit(mia, cancelled)
    await cancel(mia, cancelled)
    const rejected = await buyBundle(mia, { promo_code: code })
    await submit(mia, rejected)

    const waiting = await confirm(cancelled)
    assert.equal(waiting.status, 409, waiting.text)
    assert.equal(waiting.body.error, 'promo_code_invalid')
    assert.match(waiting.body.message, /promo code on another purchase.*send the money back\.$/)
    assert.deepEqual(await paymentsOf(mia), [])
    assert.ok((await pendingIds()).includes(rejected), 'the one waiting is untouched')

    // Nobody has the code now but a newer checkout nobody has paid: that one ends.
    await reject(rejected)
    const unpaid = await buyBundle(mia, { promo_code: code })
    assert.equal((await confirm(cancelled)).status, 200)
    assert.equal(await statusOf(), 'consumed')
    assert.equal((await submit(mia, unpaid)).body.error, 'paynow_payment_not_pending', 'one discount, one payment')

    const spent = await confirm(rejected)
    assert.equal(spent.status, 409, spent.text)
    assert.equal(spent.body.error, 'promo_code_invalid')
    assert.deepEqual((await paymentsOf(mia)).map(p => p.amountSgd), ['90.00'])
    assert.equal((await packagesOf(mia)).length, 1)
  })

  test('PRM-30 a payment marked not received can still be confirmed when the sale the code was used on since has been refunded', async () => {
    const mia = await member()
    const code = `PR${run.toUpperCase()}`
    const promo = await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, max_redemptions: 1, applies_to_all: true })
    const redemptions = async () =>
      (
        await harness.db
          .select()
          .from(schema.promoCodeRedemptions)
          .where(and(eq(schema.promoCodeRedemptions.promoCodeId, String(promo.id)), eq(schema.promoCodeRedemptions.clientId, mia.clientId)))
      )
        .map(r => [r.status, r.discountSgd])
        .sort()

    const late = await buyBundle(mia, { promo_code: code })
    await submit(mia, late)
    await reject(late)
    const other = await buyBundle(mia, { promo_code: code })
    await submit(mia, other)
    assert.equal((await confirm(other)).status, 200)
    const [pkg] = await packagesOf(mia)
    const refund = await call(admin.headers, 'POST', `/portal/admin/clients/${mia.clientId}/packages/${pkg!.id}/refund`, { reason: 'Changed their mind' })
    assert.equal(refund.status, 200, refund.text)
    assert.deepEqual(await redemptions(), [['refunded', '90.00']], 'the code is free again')

    const found = await confirm(late)
    assert.equal(found.status, 200, found.text)
    assert.deepEqual(await redemptions(), [['consumed', '90.00'], ['refunded', '90.00']], 'this sale spends it')
    const again = await checkout(mia, 'package', { package_kind: 'class', package_id: bundleId, promo_code: code })
    assert.equal(again.body.error, 'promo_code_invalid', again.text)
  })

  test('PAY-106 a run of cancelled payments does not push a confirmed one off the staff page', async () => {
    const mia = await member()
    const sold = await buyBundle(mia)
    await submit(mia, sold)
    assert.equal((await confirm(sold)).status, 200)

    const template = await buyBundle(mia)
    const [open] = (await purchasesOf(mia)).filter(p => p.status === 'open')
    const later = new Date(Date.now() + 60_000)
    for (let i = 0; i < 51; i++) {
      const [copy] = await harness.db.insert(schema.purchases).values({ ...open!, id: randomUUID() }).returning({ id: schema.purchases.id })
      await harness.db.insert(schema.paynowPayments).values({
        tenantId: one.id,
        purchaseId: copy!.id,
        amountSgd: '180.00',
        status: 'cancelled',
        submittedAt: later,
        decidedAt: later,
      })
    }

    const { decided } = (await call(admin.headers, 'GET', '/portal/admin/paynow/payments')).body
    const ids = decided.map((p: { id: string }) => p.id)
    assert.ok(ids.includes(sold))
    assert.ok(!ids.includes(template), 'an unsubmitted one is not staff’s to see')
    assert.equal(decided.filter((p: { status: string }) => p.status === 'cancelled').length, 50)
    const times = decided.map((p: { decided_at: string }) => Date.parse(p.decided_at))
    assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first')
  })

  test('PAY-107 a workshop tier is held by a payment waiting on staff, and not by one the member cancelled, which is then refused with what to do', async () => {
    const mia = await member()
    const workshop = await fixtures.insertRow('workshops', one.id, { name: `Tier day ${run}`, lifecycle: 'active' })
    const startsAt = new Date(Date.now() + 7 * 86_400_000)
    const day = await fixtures.insertRow('workshop_days', one.id, {
      workshop_id: workshop.id,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + 3_600_000).toISOString(),
      capacity_online: 5,
    })
    const tierNamed = async (name: string) => {
      const tier = await fixtures.insertRow('workshop_tiers', one.id, { workshop_id: workshop.id, name, regular_price_sgd: '90.00' })
      await fixtures.insertRow('workshop_tier_days', one.id, { workshop_tier_id: tier.id, workshop_day_id: day.id })
      return tier
    }
    const tier = await tierNamed('Full day')
    await tierNamed('Half day')
    const remove = () => call(admin.headers, 'DELETE', `/portal/admin/workshops/${workshop.id}/tiers/${tier.id}`)

    const started = await checkout(mia, 'workshop', { workshop_id: workshop.id, workshop_tier_id: tier.id })
    const id = started.body.paynow_payment_id
    assert.equal((await remove()).body.error, 'workshop_tier_has_open_purchases', 'the QR is still up')
    await submit(mia, id)
    assert.equal((await remove()).body.error, 'workshop_tier_has_open_purchases', 'staff have yet to look')
    await cancel(mia, id)
    const removed = await remove()
    assert.ok(removed.status < 300, removed.text)

    const late = await confirm(id)
    assert.equal(late.status, 409, late.text)
    assert.equal(late.body.error, 'workshop_tier_not_found')
    assert.match(late.body.message, /Please send the money back\.$/)
    assert.deepEqual(await paymentsOf(mia), [])
  })

  test('PAY-110 undoing a confirmation takes back what it granted, puts the payment back in front of staff, and it can be confirmed again', async () => {
    const mia = await member()
    const noa = await member()
    const code = `UNDO${run.toUpperCase()}`
    await fixtures.insertRow('promo_codes', one.id, { code, kind: 'percent', percent_off: 50, max_redemptions: 1, applies_to_all: true })
    const id = await buyBundle(mia, { promo_code: code })
    await submit(mia, id)
    assert.equal((await undo(id)).body.error, 'paynow_payment_not_pending', 'nothing is confirmed yet')
    await confirm(id)
    assert.equal((await undo(id, instructor)).status, 403)
    assert.equal((await undo(id, adminAtTwo)).status, 404)

    const undone = await undo(id)
    assert.equal(undone.status, 200, undone.text)
    assert.deepEqual((await packagesOf(mia)).map(p => p.active), [false])
    assert.deepEqual((await paymentsOf(mia)).map(p => p.status), ['refunded'], 'the record of it stays')
    assert.ok((await receiptsOf(mia))[0]!.refundedAt, 'its Receipt is void')
    assert.ok((await pendingIds()).includes(id), 'staff are asked again')
    const page = await call(mia.headers, 'GET', `/me/paynow/${id}`)
    assert.deepEqual([page.body.status, page.body.amount_sgd], ['submitted', '90.00'])
    const taken = await checkout(noa, 'package', { package_kind: 'class', package_id: bundleId, promo_code: code })
    assert.equal(taken.body.error, 'promo_code_invalid', 'the payment still holds its Promo Code')
    const [trail] = await harness.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.targetId, id), eq(schema.auditLog.action, 'paynow_confirmation_undone')))
    assert.equal(trail?.actorStaffId, admin.row.id)
    assert.equal((await undo(id)).status, 409, 'once')

    const again = await confirm(id)
    assert.equal(again.status, 200, again.text)
    assert.equal((await packagesOf(mia)).filter(p => p.active).length, 1)
    assert.deepEqual((await paymentsOf(mia)).map(p => [p.status, p.amountSgd]).sort(), [['refunded', '90.00'], ['succeeded', '90.00']])
    const receipts = await receiptsOf(mia)
    assert.equal(receipts.length, 2)
    assert.equal(receipts.filter(r => r.refundedAt === null).length, 1)
    const redemptions = await harness.db
      .select()
      .from(schema.promoCodeRedemptions)
      .where(eq(schema.promoCodeRedemptions.clientId, mia.clientId))
    assert.deepEqual(redemptions.map(r => r.status), ['consumed'], 'one discount, one sale')
    assert.deepEqual(fake.calls, [])
  })

  test('FIN-127 who staff said processed a PayNow purchase is kept when its confirmation is undone and made again; where nobody did, it stays the customer’s', async () => {
    const processorOf = async (who: Member) => {
      const page = await call(admin.headers, 'GET', `/portal/admin/clients/${who.clientId}`)
      return page.body.packages[0].processed_by
    }
    for (const correct of [true, false]) {
      const mia = await member()
      const id = await buyBundle(mia)
      await submit(mia, id)
      await confirm(id)
      const before = await processorOf(mia)
      assert.equal(before.by, 'customer')
      if (correct) {
        const path = `/portal/admin/finance/sales/${before.sale.of}/${before.sale.id}/processed-by`
        const set = await call(admin.headers, 'PUT', path, { processed_by: instructor.row.id })
        assert.equal(set.status, 200, set.text)
      }
      assert.equal((await undo(id)).status, 200)
      assert.equal((await confirm(id)).status, 200)

      const after = await processorOf(mia)
      assert.notEqual(after.sale.id, before.sale.id, 'confirmed again, it is a new Purchase')
      assert.deepEqual([after.by, after.staff_id], correct ? ['staff', instructor.row.id] : ['customer', null])
      const stored = await purchasesOf(mia)
      assert.deepEqual(stored.map(p => p.processedByStaffId), correct ? [instructor.row.id, instructor.row.id] : [null, null])
    }
  })

  test('FIN-157 a PayNow sale confirmed, undone and confirmed again names who confirmed it each time', async () => {
    const named = (who: Staff, name: string) => harness.db.update(schema.staffUsers).set({ name }).where(eq(schema.staffUsers.id, who.row.id))
    const other = await fixtures.staffAt(one, fixtures.at('second-confirmer'), 'admin')
    await named(admin, `First ${run}`)
    await named(other, `Second ${run}`)
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    await confirm(id)
    assert.equal((await undo(id)).status, 200)
    const confirmers = async () =>
      Promise.all(
        (await purchasesOf(mia)).map(async p => [p.status, (await call(admin.headers, 'GET', `/portal/admin/finance/sales/purchase/${p.id}`)).body.paynow_confirmed_by]),
      ).then(all => all.sort())
    assert.deepEqual(await confirmers(), [['open', null], ['refunded', `First ${run}`]])
    const again = await call(other.headers, 'POST', `/portal/admin/paynow/payments/${id}/confirm`)
    assert.equal(again.status, 200, again.text)
    assert.deepEqual(await confirmers(), [['paid', `Second ${run}`], ['refunded', `First ${run}`]])
  })

  test('PAY-110 a trial whose confirmation was undone can still be confirmed', async () => {
    const mia = await member()
    const [source] = await harness.db.select().from(schema.classPackages).where(eq(schema.classPackages.id, bundleId))
    const trial = await fixtures.insertRow('class_packages', one.id, {
      name: `PayNow trial ${run}`,
      kind: 'credit_bundle',
      is_trial: true,
      entity_id: source!.entityId,
      credits: 1,
      validity_days: 14,
      price_sgd: '20.00',
    })
    const started = await checkout(mia, 'package', { package_kind: 'class', package_id: trial.id })
    const id = started.body.paynow_payment_id
    assert.ok(id, started.text)
    await submit(mia, id)
    await confirm(id)
    assert.equal((await undo(id)).status, 200)

    const again = await confirm(id)
    assert.equal(again.status, 200, again.text)
    const second = await checkout(mia, 'package', { package_kind: 'class', package_id: trial.id })
    assert.equal(second.body.error, 'trial_already_used', 'and it is still one trial each')
  })

  test('PAY-111 a confirmation is not undone once the member has booked with it, nor after a refund, and says what to do instead', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    await confirm(id)
    const [pkg] = await packagesOf(mia)
    const booking = await fixtures.insertRow('bookings', one.id, {
      client_id: mia.clientId,
      client_package_id: pkg!.id,
      state: 'confirmed',
      qr_token: randomUUID(),
    })

    const refused = await undo(id)
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.body.error, 'paynow_undo_refused')
    assert.match(refused.body.message, /Refund it from their page instead/)
    assert.equal((await packagesOf(mia))[0]!.active, true)
    assert.ok(!(await pendingIds()).includes(id))

    await harness.db.update(schema.bookings).set({ state: 'cancelled' }).where(eq(schema.bookings.id, String(booking.id)))
    assert.equal((await undo(id)).status, 200, 'the booking is gone')

    await confirm(id)
    const live = (await packagesOf(mia)).find(p => p.active)!
    const refund = await call(admin.headers, 'POST', `/portal/admin/clients/${mia.clientId}/packages/${live.id}/refund`, { reason: 'Changed their mind' })
    assert.equal(refund.status, 200, refund.text)
    assert.equal((await undo(id)).body.error, 'already_refunded')
  })

  test('PAY-111 a confirmation is not undone once a credit was kept or a balance changed, nor once a corporate session is scheduled or held', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    await confirm(id)
    const [pkg] = await packagesOf(mia)
    await harness.db.insert(schema.creditMovements).values({
      tenantId: one.id,
      clientId: mia.clientId,
      clientPackageId: pkg!.id,
      cause: 'kept',
      delta: 0,
      balanceAfter: 4,
      actor: 'member',
    })
    assert.equal((await undo(id)).body.error, 'paynow_undo_refused')

    const offsite = await fixtures.insertRow('corporate_packages', one.id, { name: `Team day ${run}`, price_sgd: '500.00' })
    const team = (await checkout(mia, 'package', { package_kind: 'corporate', package_id: offsite.id })).body.paynow_payment_id
    await submit(mia, team)
    assert.equal((await confirm(team)).status, 200)
    const requests = eq(schema.corporateRequests.clientId, mia.clientId)
    for (const status of ['scheduled', 'attended'] as const) {
      await harness.db.update(schema.corporateRequests).set({ status }).where(requests)
      const refused = await undo(team)
      assert.equal(refused.body.error, 'paynow_undo_refused', status)
      assert.match(refused.body.message, /session has already been scheduled/)
    }
    await harness.db.update(schema.corporateRequests).set({ status: 'pending' }).where(requests)
    assert.equal((await undo(team)).status, 200)
    const [closed] = await harness.db.select().from(schema.corporateRequests).where(requests)
    assert.equal(closed!.status, 'cancelled')
  })

  test('PAY-111 PKG-126 a confirmation is undone once the no-show it paid for was moved to another package, and not before', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    await confirm(id)
    const [pkg] = await packagesOf(mia)
    const other = await fixtures.insertRow('client_packages', one.id, {
      client_id: mia.clientId,
      credits_or_sessions_remaining: 5,
      expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      active: true,
    })
    const held = await fixtures.insertRow('classes', one.id, {
      starts_at: new Date(Date.now() - 7_200_000).toISOString(),
      ends_at: new Date(Date.now() - 3_600_000).toISOString(),
      capacity_online: 5,
      credit_cost: 1,
    })
    const booked = await call(admin.headers, 'POST', `/portal/admin/schedule/classes/${held.id}/bookings`, {
      client_id: mia.clientId,
      client_package_id: pkg!.id,
    })
    assert.equal(booked.status, 201, booked.text)
    const bookingId = booked.body.booking_id as string
    assert.equal((await call(admin.headers, 'POST', `/portal/admin/bookings/${bookingId}/no-show`)).status, 200)
    assert.equal((await undo(id)).body.error, 'paynow_undo_refused')

    const moved = await call(admin.headers, 'POST', `/portal/admin/bookings/${bookingId}/package-change`, {
      current_client_package_id: pkg!.id,
      client_package_id: other.id,
      reason: 'Paid for on the other package',
    })
    assert.equal(moved.status, 200, moved.text)
    const undone = await undo(id)
    assert.equal(undone.status, 200, undone.text)
  })

  test('PAY-111 a plan is not undone while an Add-On for it is being paid for, and an Add-On is not confirmed onto a plan taken back since', async () => {
    const mia = await member()
    const home = await fixtures.insertRow('locations', one.id, { name: `PayNow home ${run}` })
    await fixtures.insertRow('locations', one.id, { name: `PayNow second ${run}` })
    const unlimited = await fixtures.insertRow('class_packages', one.id, {
      name: `PayNow unlimited ${run}`,
      kind: 'unlimited',
      credits: null,
      validity_days: null,
      duration_months: 3,
      price_sgd: '300.00',
    })
    const plan = (await checkout(mia, 'package', { package_kind: 'class', package_id: unlimited.id, location_id: home.id })).body.paynow_payment_id
    await submit(mia, plan)
    assert.equal((await confirm(plan)).status, 200)
    const [pkg] = await packagesOf(mia)
    const bought = await checkout(mia, 'cross-location', { client_package_id: pkg!.id })
    const addOn = bought.body.paynow_payment_id
    assert.ok(addOn, bought.text)
    assert.equal((await undo(plan)).body.error, 'paynow_undo_refused', 'its page is still open')
    await submit(mia, addOn)
    assert.equal((await undo(plan)).body.error, 'paynow_undo_refused', 'and staff are looking for its money')

    const refund = await call(admin.headers, 'POST', `/portal/admin/clients/${mia.clientId}/packages/${pkg!.id}/refund`, { reason: 'Moving away' })
    assert.equal(refund.status, 200, refund.text)
    const late = await confirm(addOn)
    assert.equal(late.status, 409, late.text)
    assert.equal(late.body.error, 'cross_location_plan_not_live')
    assert.match(late.body.message, /taken back since they paid.*send the money back/)
    assert.equal((await packagesOf(mia))[0]!.crossLocationPaidSgd, null)
    assert.equal((await paymentsOf(mia)).length, 1, 'the Add-On records nothing')
  })

  test('PAY-111 undoing a workshop place frees it, and an undone Merch sale leaves nothing to collect', async () => {
    const mia = await member()
    const workshop = await fixtures.insertRow('workshops', one.id, { name: `Undo day ${run}`, lifecycle: 'active' })
    const startsAt = new Date(Date.now() + 7 * 86_400_000)
    const day = await fixtures.insertRow('workshop_days', one.id, {
      workshop_id: workshop.id,
      starts_at: startsAt.toISOString(),
      ends_at: new Date(startsAt.getTime() + 3_600_000).toISOString(),
      capacity_online: 1,
    })
    const tier = await fixtures.insertRow('workshop_tiers', one.id, { workshop_id: workshop.id, name: 'Full day', regular_price_sgd: '90.00' })
    await fixtures.insertRow('workshop_tier_days', one.id, { workshop_tier_id: tier.id, workshop_day_id: day.id })
    const item = await fixtures.insertRow('merch', one.id, { title: `Strap ${run}`, price_sgd: '15.00' })
    const placesOf = async () =>
      (await harness.db.select().from(schema.bookings).where(eq(schema.bookings.clientId, mia.clientId))).map(b => b.state).sort()

    const place = (await checkout(mia, 'workshop', { workshop_id: workshop.id, workshop_tier_id: tier.id })).body.paynow_payment_id
    await submit(mia, place)
    await confirm(place)
    assert.deepEqual(await placesOf(), ['confirmed'])
    assert.equal((await undo(place)).status, 200)
    assert.deepEqual(await placesOf(), ['cancelled'])
    assert.equal((await confirm(place)).status, 200)
    assert.deepEqual(await placesOf(), ['cancelled', 'confirmed'])

    const strap = (await checkout(mia, 'merch', { merch_id: item.id })).body.paynow_payment_id
    await submit(mia, strap)
    await confirm(strap)
    assert.equal((await undo(strap)).status, 200)
    const orders = await call(mia.headers, 'GET', '/me/merch-orders')
    assert.deepEqual(orders.body.orders.map((o: { refunded: boolean }) => o.refunded), [true])
  })

  test('NTF-80 undoing a confirmation emails the member once that it is being checked again, and never that money was refunded', async () => {
    const mia = await member()
    const id = await buyBundle(mia)
    await submit(mia, id)
    await confirm(id)
    await undo(id)

    const mail = await harness.db.select().from(schema.emailLog).where(eq(schema.emailLog.recipientUserId, mia.clientId))
    const undone = mail.filter(m => m.templateSlug === 'paynow_confirmation_undone')
    assert.equal(undone.length, 1)
    assert.match(undone[0]!.subjectRendered, /is being checked again/)
    assert.ok(undone[0]!.bodyRendered.includes('S$180.00'))
    assert.ok(undone[0]!.bodyRendered.includes(`href="http://${one.slug}.localhost:3000/checkout/paynow/${id}"`))
    assert.deepEqual(mail.filter(m => m.templateSlug === 'purchase_refunded'), [], 'no money is going back')
  })

  test('PAY-96 a part payment cannot be made by PayNow', async () => {
    const mia = await member()
    const res = await checkout(mia, 'package', { package_kind: 'class', package_id: bundleId, part_payment_sgd: 50 })
    assert.equal(res.status, 400, res.text)
    assert.equal(res.body.error, 'paynow_card_only')
    assert.deepEqual(await purchasesOf(mia), [])
  })
})
