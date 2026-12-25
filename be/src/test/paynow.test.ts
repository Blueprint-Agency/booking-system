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
  const confirm = (id: string, by: Staff = admin) => call(by.headers, 'POST', `/portal/admin/paynow/payments/${id}/confirm`)
  const reject = (id: string, reason = 'No such payment') =>
    call(admin.headers, 'POST', `/portal/admin/paynow/payments/${id}/reject`, { reason })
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

  test('PAY-96 a part payment cannot be made by PayNow', async () => {
    const mia = await member()
    const res = await checkout(mia, 'package', { package_kind: 'class', package_id: bundleId, part_payment_sgd: 50 })
    assert.equal(res.status, 400, res.text)
    assert.equal(res.body.error, 'paynow_card_only')
    assert.deepEqual(await purchasesOf(mia), [])
  })
})
