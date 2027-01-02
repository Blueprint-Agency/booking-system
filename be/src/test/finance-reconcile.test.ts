import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { integrationTestsEnabled, SKIP_REASON, startTestApp, type TestApp } from './harness'

/**
 * Finance reconciled against what actually happened to the money: every sale
 * in the period it was made, once, whatever happened to the member or to the
 * payments afterwards. Over real HTTP, as the admin reads it.
 */

const run = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)
const DOMAIN = `${run}.finance-reconcile.test`
const PROMO_CODE = `REC${run}`.toUpperCase()
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

/**
 * A random stretch of the 1970s: finance.test.ts sits in the 1990s,
 * finance-entity.test.ts in the 1980s and payroll.test.ts in the 2000s, so no
 * other file's rows fall inside a window read here.
 */
const BASE = Date.UTC(1972, 0, 1) + Math.floor(Math.random() * 1500) * DAY
const at = (days: number, hours = 10) => new Date(BASE + days * DAY + hours * HOUR)
const span = (from: number, to: number) => ({ from: at(from, 0).toISOString(), to: at(to, 0).toISOString() })

/** Each scenario reads windows of its own, so none moves another's figures. */
const PLAN_MONTH = span(0, 30)
const ADDON_MONTH = span(30, 60)
const DELETED_MONTH = span(100, 130)
const PART_PAID_MONTH = span(200, 230)
const TAGGED_ADDON_MONTH = span(330, 360)
const TICKET_MONTH = span(400, 430)
const OLDER_DELETION_MONTH = span(500, 530)
const FIRST_ADDON_MONTH = span(600, 630)
const SECOND_ADDON_MONTH = span(660, 690)
const DUPLICATE_ADDON_MONTH = span(700, 730)
const ATTACHED_ADDON_MONTH = span(800, 830)
const REFUND_LOCATION_MONTH = span(900, 930)
const PAID_THROUGH_MONTH = span(1000, 1030)
const FEES_MONTH = span(1100, 1130)
const EXPORT_MONTH = span(1200, 1230)
const CORRECTED_FEE_MONTH = span(1300, 1330)
const RETURNED_FEE_MONTH = span(1400, 1430)
const PAID_WHERE_MONTH = span(1500, 1530)

type Line = {
  kind: string
  type: string
  id: string
  occurred_at: string
  variant: string | null
  user_name: string | null
  client_id: string | null
  location_id: string | null
  list_price_sgd: number | null
  processed_by: { by: string; staff_id: string | null; name: string } | null
  paid_sgd: number | null
  discount_sgd: number | null
  promo_code: string | null
  refunded: boolean
  method_label: string | null
  paid_through: { through: string; method: string | null; in_app: boolean; amount_sgd: number }[]
  paid_where: string | null
  stripe_fee_sgd: number | null
  stripe_fees_missing: number
  receipt: { id: string; number: string } | null
}
type Totals = { gross_sgd: number; discounts_sgd: number; refunds_sgd: number; instructor_pay_sgd: number; net_sgd: number }
type Flow = {
  in_sgd: number
  out_sgd: number
  net_sgd: number
  revenue_sgd: number
  stripe_fees_sgd: number
  stripe_fees_missing: number
  expenses_sgd: number
  profit_sgd: number
}
type Ledger = Flow & { rows: Line[]; totals: Totals; card_outside: boolean }
type Overview = Flow & {
  totals: Totals
  revenue_by_payment: {
    stripe_sgd: number
    not_stripe_sgd: number
    not_stripe: { method: string | null; amount_sgd: number }[]
  }
}

describe('Finance reconciled', { skip: integrationTestsEnabled ? false : SKIP_REASON }, () => {
  let harness!: TestApp
  let schema!: typeof import('../db/schema')
  let tenantId!: string
  let locationId!: string
  let admin!: Record<string, string>

  const emailFor = (handle: string) => `${handle}@${DOMAIN}`
  /** A payment intent this file made, findable by `after` once its member is gone. */
  const intent = () => `pi_rec_${run}_${randomUUID().slice(0, 8)}`

  async function member(handle: string): Promise<string> {
    const [row] = await harness.db
      .insert(schema.clients)
      .values({
        tenantId,
        authUserId: `reconcile-${randomUUID()}`,
        email: emailFor(handle),
        name: `${handle} ${run}`,
        phone: '+6580000000',
      })
      .returning({ id: schema.clients.id })
    return row!.id
  }

  /**
   * Every Purchase and workshop this file makes, for `after`: once a member is
   * permanently deleted their accounts rows are kept with nothing on them that
   * says whose they were, so they cannot be found by the member or by a tag.
   */
  const made = { purchases: [] as string[], workshops: [] as string[] }

  async function purchase(
    clientId: string,
    kind: 'class_package' | 'cross_location_add_on' | 'corporate_package' | 'workshop',
    total: string,
    opts: { status: 'paid' | 'refunded'; createdAt: Date; settledAt?: Date },
  ): Promise<string> {
    const [row] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId,
        clientId,
        kind,
        totalSgd: total,
        amountPaidSgd: opts.status === 'refunded' ? '0.00' : total,
        status: opts.status,
        settledAt: opts.settledAt ?? opts.createdAt,
        createdAt: opts.createdAt,
        // What checkout leaves on one: ids, the member's among them.
        metadata: { client_id: clientId },
      })
      .returning({ id: schema.purchases.id })
    made.purchases.push(row!.id)
    return row!.id
  }

  async function payment(
    clientId: string,
    purchaseId: string,
    kind: 'class_package' | 'corporate_package' | 'workshop',
    amount: string,
    paidAt: Date,
    opts: {
      refundedAt?: Date
      clientPackageId?: string
      provider?: 'stripe' | 'paynow' | 'manual'
      method?: string
      fee?: string
      partRefunds?: { at: string; amount_sgd: string }[]
    } = {},
  ): Promise<string> {
    const [row] = await harness.db
      .insert(schema.stripePayments)
      .values({
        tenantId,
        paymentIntentId: intent(),
        purchaseId,
        amountSgd: amount,
        kind,
        clientId,
        clientPackageId: opts.clientPackageId ?? null,
        status: opts.refundedAt ? 'refunded' : 'succeeded',
        refundedAt: opts.refundedAt ?? null,
        provider: opts.provider ?? 'stripe',
        method: opts.method ?? null,
        feeSgd: opts.fee ?? null,
        partRefunds: opts.partRefunds ?? [],
        createdAt: paidAt,
      })
      .returning({ id: schema.stripePayments.id })
    return row!.id
  }

  async function plan(
    clientId: string,
    purchasedAt: Date,
    price: string,
    opts: { unlimited?: boolean; addOn?: string; purchaseId: string; active?: boolean },
  ): Promise<string> {
    const [row] = await harness.db
      .insert(schema.clientPackages)
      .values({
        tenantId,
        clientId,
        kind: opts.unlimited ? 'unlimited' : 'credit_bundle',
        locationId: opts.unlimited ? locationId : null,
        durationMonths: opts.unlimited ? 3 : null,
        validityDays: opts.unlimited ? null : 30,
        crossLocationPaidSgd: opts.addOn ?? null,
        creditsOrSessionsRemaining: opts.unlimited ? null : 10,
        purchaseId: opts.purchaseId,
        active: opts.active ?? true,
        purchasedAt,
        listPriceSgd: price,
        amountPaidSgd: price,
      })
      .returning({ id: schema.clientPackages.id })
    return row!.id
  }

  async function ledger(query: Record<string, string>): Promise<Ledger> {
    const res = await harness.app.request(`/api/v1/portal/admin/finance?${new URLSearchParams(query)}`, { headers: admin })
    const text = await res.text()
    assert.equal(res.status, 200, text)
    return JSON.parse(text) as Ledger
  }

  const rowsOf = (l: Ledger, id: string, kind?: string) => l.rows.filter(r => r.id === id && (!kind || r.kind === kind))
  const only = (l: Ledger, id: string, kind: string) => {
    const found = rowsOf(l, id, kind)
    assert.equal(found.length, 1, `one ${kind} row ${id}: ${JSON.stringify(l.rows)}`)
    return found[0]!
  }

  before(async () => {
    harness = await startTestApp()
    schema = await import('../db/schema')
    tenantId = harness.tenants.one.id
    const [location] = await harness.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenantId))
      .limit(1)
    assert.ok(location, 'expected a seeded location')
    locationId = location.id

    const email = emailFor('admin')
    admin = await harness.signInAs('staff', email, harness.tenants.one)
    const [authUser] = await harness.db
      .select({ id: schema.staffAuthUsers.id })
      .from(schema.staffAuthUsers)
      .where(eq(schema.staffAuthUsers.email, email))
    await harness.db
      .insert(schema.staffUsers)
      .values({ tenantId, email, name: `Admin ${run}`, role: 'admin', status: 'active', authUserId: authUser!.id })
  })

  after(async () => {
    if (!harness) return
    const ours = `%@${DOMAIN}`
    const staffIds = sql`SELECT id FROM staff_users WHERE email LIKE ${ours}`
    const intents = `pi_rec_${run}_%`
    // Never empty, so `IN` always has something to list.
    const nil = '00000000-0000-0000-0000-000000000000'
    // And the Add-Ons staff attached to this file's plans, each a sale of its own.
    const attached = await harness.db.execute<{ purchase_id: string }>(sql`
      DELETE FROM stripe_payments WHERE payment_intent_id LIKE 'manual_%' AND client_package_id IN
        (SELECT id FROM client_packages WHERE purchase_id IN ${[nil, ...made.purchases]})
      RETURNING purchase_id`)
    const purchaseIds = [nil, ...made.purchases, ...attached.map(r => r.purchase_id)]
    await harness.db.execute(sql`DELETE FROM receipts WHERE purchase_id IN ${purchaseIds}`)
    const workshopIds = [nil, ...made.workshops]
    await harness.db.execute(sql`DELETE FROM audit_log WHERE actor_staff_id IN (${staffIds})`)
    await harness.db.execute(sql`DELETE FROM stripe_payments WHERE payment_intent_id LIKE ${intents}`)
    await harness.db.execute(
      sql`DELETE FROM manual_adjustments WHERE client_package_id IN (SELECT id FROM client_packages WHERE purchase_id IN ${purchaseIds})`,
    )
    await harness.db.execute(sql`DELETE FROM client_packages WHERE purchase_id IN ${purchaseIds}`)
    await harness.db.execute(sql`DELETE FROM merch_orders WHERE stripe_payment_intent_id LIKE ${intents}`)
    await harness.db.execute(sql`DELETE FROM bookings WHERE workshop_id IN ${workshopIds}`)
    // Those of the workshops too: deletion opens one for a ticket that had none.
    await harness.db.execute(
      sql`DELETE FROM purchases WHERE id IN ${purchaseIds} OR metadata->'workshop_ticket'->>'workshop_id' IN ${workshopIds}`,
    )
    await harness.db.execute(sql`DELETE FROM workshop_tiers WHERE workshop_id IN ${workshopIds}`)
    await harness.db.execute(sql`DELETE FROM workshops WHERE id IN ${workshopIds}`)
    await harness.db.execute(sql`DELETE FROM promo_codes WHERE code = ${PROMO_CODE}`)
    await harness.db.execute(sql`DELETE FROM clients WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_users WHERE email LIKE ${ours}`)
    await harness.db.execute(sql`DELETE FROM staff_auth_users WHERE email LIKE ${ours}`)
    await harness.close()
  })

  test('FIN-73 a Cross-Location Add-On bought on its own, a month after its plan, sits in the month it was bought, not the plan’s', async () => {
    const mia = await member('mia')
    const planPurchase = await purchase(mia, 'class_package', '300.00', { status: 'paid', createdAt: at(5) })
    await payment(mia, planPurchase, 'class_package', '300.00', at(5))
    // The plan's own sale, and an Add-On bought later on a Purchase of its own,
    // whose payment names the plan (services/billing/webhook-handler.ts).
    const planId = await plan(mia, at(5), '300.00', { unlimited: true, addOn: '45.00', purchaseId: planPurchase })
    const addOnPurchase = await purchase(mia, 'cross_location_add_on', '45.00', { status: 'paid', createdAt: at(40) })
    await payment(mia, addOnPurchase, 'class_package', '45.00', at(40), { clientPackageId: planId })

    const planMonth = await ledger(PLAN_MONTH)
    assert.equal(only(planMonth, planId, 'purchase').paid_sgd, 300)
    assert.equal(rowsOf(planMonth, planId, 'addon').length, 0, 'the Add-On was not bought in the plan’s month')
    assert.equal(planMonth.totals.gross_sgd, 300)

    const addOnMonth = await ledger(ADDON_MONTH)
    const addOn = only(addOnMonth, planId, 'addon')
    assert.equal(addOn.occurred_at, at(40).toISOString(), 'on the date its own sale settled')
    assert.equal(addOn.paid_sgd, 45)
    assert.equal(addOn.refunded, false)
    assert.equal(rowsOf(addOnMonth, planId, 'purchase').length, 0)
    assert.equal(addOnMonth.totals.gross_sgd, 45)
    assert.equal(addOnMonth.totals.net_sgd, 45)
  })

  test('FIN-73 an Add-On bought on its own and refunded is tagged refunded; the plan’s own Refund, which does not return it, does not tag it', async () => {
    const noor = await member('noor')
    // A plan refunded in full; its Add-On, bought later on its own Purchase, is not returned with it.
    const refundedPlanPurchase = await purchase(noor, 'class_package', '200.00', { status: 'refunded', createdAt: at(306) })
    await payment(noor, refundedPlanPurchase, 'class_package', '200.00', at(306), { refundedAt: at(350) })
    const refundedPlan = await plan(noor, at(306), '200.00', {
      unlimited: true,
      addOn: '30.00',
      purchaseId: refundedPlanPurchase,
      active: false,
    })
    const keptAddOn = await purchase(noor, 'cross_location_add_on', '30.00', { status: 'paid', createdAt: at(341) })
    await payment(noor, keptAddOn, 'class_package', '30.00', at(341), { clientPackageId: refundedPlan })

    // A plan kept; its Add-On, bought on its own, refunded on its own.
    const keptPlanPurchase = await purchase(noor, 'class_package', '250.00', { status: 'paid', createdAt: at(307) })
    await payment(noor, keptPlanPurchase, 'class_package', '250.00', at(307))
    const keptPlan = await plan(noor, at(307), '250.00', { unlimited: true, addOn: '20.00', purchaseId: keptPlanPurchase })
    const refundedAddOn = await purchase(noor, 'cross_location_add_on', '20.00', { status: 'refunded', createdAt: at(342) })
    const addOnRefund = await payment(noor, refundedAddOn, 'class_package', '20.00', at(342), {
      clientPackageId: keptPlan,
      refundedAt: at(345),
    })

    const l = await ledger(TAGGED_ADDON_MONTH)
    assert.equal(only(l, refundedPlan, 'addon').refunded, false, 'the plan’s Refund returned none of it')
    assert.equal(only(l, keptPlan, 'addon').refunded, true, 'its own Purchase was refunded')
    assert.equal(only(l, addOnRefund, 'refund').paid_sgd, -20)
    // Gross 30 + 20; Refunds 200 (the plan, on day 350) + 20 (the Add-On, on day 345).
    assert.deepEqual(l.totals, { gross_sgd: 50, discounts_sgd: 0, refunds_sgd: 220, instructor_pay_sgd: 0, net_sgd: -170 })
  })

  const addOnRows = (l: Ledger) =>
    l.rows
      .filter(r => r.type === 'addon')
      .map(r => [r.occurred_at, r.paid_sgd, r.refunded])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))

  /** The period's tiles, off the list and off the overview, which must say the same. */
  async function totalsOf(query: Record<string, string>): Promise<Totals> {
    const { totals } = await ledger(query)
    assert.deepEqual((await overviewOf(query)).totals, totals)
    return totals
  }

  /** The overview, whose Revenue must be the same read by what was sold, by how it was paid and off Net. */
  async function overviewOf(query: Record<string, string>): Promise<Overview> {
    const res = await harness.app.request(`/api/v1/portal/admin/finance/overview?${new URLSearchParams(query)}`, { headers: admin })
    const text = await res.text()
    assert.equal(res.status, 200, text)
    const o = JSON.parse(text) as Overview
    const cents = (...sgd: number[]) => sgd.reduce((s, v) => s + Math.round(v * 100), 0)
    const { totals: t, revenue_by_payment: by } = o
    assert.equal(cents(o.revenue_sgd), cents(t.gross_sgd, -t.discounts_sgd, -t.refunds_sgd))
    assert.equal(cents(o.revenue_sgd), cents(by.stripe_sgd, by.not_stripe_sgd))
    assert.equal(cents(by.not_stripe_sgd), cents(...by.not_stripe.map(m => m.amount_sgd)))
    assert.equal(cents(t.net_sgd), cents(o.revenue_sgd, -t.instructor_pay_sgd))
    assert.equal(cents(o.expenses_sgd), cents(t.instructor_pay_sgd, o.stripe_fees_sgd))
    assert.equal(cents(o.profit_sgd), cents(o.revenue_sgd, -o.expenses_sgd))
    return o
  }

  /** What staff do on the member's profile: null removes the Add-On. */
  async function setAddOn(clientId: string, planId: string, paid: number | null) {
    const res = await harness.app.request(`/api/v1/portal/admin/clients/${clientId}/packages/${planId}/cross-location`, {
      method: 'POST',
      headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paid_sgd: paid, processed_by: 'customer', reason: 'Counter' }),
    })
    assert.equal(res.status, 200, await res.text())
  }

  test('FIN-80 an Add-On bought, refunded, removed by staff and bought again at another price is two sales, each on its own date at its own price', async () => {
    const ana = await member('ana')
    const planPurchase = await purchase(ana, 'class_package', '300.00', { status: 'paid', createdAt: at(590) })
    await payment(ana, planPurchase, 'class_package', '300.00', at(590))
    // As staff's removal and the second sale left it: the column holds the second price.
    const planId = await plan(ana, at(590), '300.00', { unlimited: true, addOn: '120.00', purchaseId: planPurchase })
    const first = await purchase(ana, 'cross_location_add_on', '100.00', { status: 'refunded', createdAt: at(605) })
    await payment(ana, first, 'class_package', '100.00', at(605), { clientPackageId: planId, refundedAt: at(610) })
    const second = await purchase(ana, 'cross_location_add_on', '120.00', { status: 'paid', createdAt: at(665) })
    await payment(ana, second, 'class_package', '120.00', at(665), { clientPackageId: planId })

    assert.deepEqual(addOnRows(await ledger(FIRST_ADDON_MONTH)), [[at(605).toISOString(), 100, true]])
    const firstMonth = { gross_sgd: 100, discounts_sgd: 0, refunds_sgd: 100, instructor_pay_sgd: 0, net_sgd: 0 }
    assert.deepEqual(await totalsOf(FIRST_ADDON_MONTH), firstMonth)

    assert.deepEqual(addOnRows(await ledger(SECOND_ADDON_MONTH)), [[at(665).toISOString(), 120, false]])
    const secondMonth = { gross_sgd: 120, discounts_sgd: 0, refunds_sgd: 0, instructor_pay_sgd: 0, net_sgd: 120 }
    assert.deepEqual(await totalsOf(SECOND_ADDON_MONTH), secondMonth)

    // Both sales are filed where the plan is.
    const both = span(600, 690)
    const atLocation = await ledger({ ...both, location: locationId })
    assert.deepEqual(addOnRows(atLocation).map(r => r[1]), [100, 120])
    // And the first one's Refund beside them (FIN-83).
    assert.deepEqual(atLocation.rows.map(r => r.kind).sort(), ['addon', 'addon', 'refund'])
    assert.equal(new Set(atLocation.rows.map(r => `${r.kind}:${r.id}`)).size, 3, 'rows a table can tell apart')
    assert.deepEqual(addOnRows(await ledger({ ...both, entity: 'none' })).map(r => r[1]), [100, 120])
    assert.deepEqual(addOnRows(await ledger({ ...both, location: 'unattributed' })), [])

    const res = await harness.app.request(`/api/v1/portal/admin/finance/export?${new URLSearchParams(both)}`, { headers: admin })
    const lines = (await res.text()).split('\r\n').filter(line => line.includes(',Add-on,'))
    assert.equal(lines.length, 2, 'and two lines of the CSV')

    // Staff taking the Add-On away changes what the plan covers, not what was sold.
    await setAddOn(ana, planId, null)
    assert.deepEqual(await totalsOf(FIRST_ADDON_MONTH), firstMonth)
    assert.deepEqual(await totalsOf(SECOND_ADDON_MONTH), secondMonth)
  })

  test('FIN-81 two payments for one Add-On are two sales until the duplicate is refunded, and Net then keeps the one the studio holds', async () => {
    const dee = await member('dee')
    const planPurchase = await purchase(dee, 'class_package', '300.00', { status: 'paid', createdAt: at(690) })
    const planId = await plan(dee, at(690), '300.00', { unlimited: true, addOn: '50.00', purchaseId: planPurchase })
    const kept = await purchase(dee, 'cross_location_add_on', '50.00', { status: 'paid', createdAt: at(705) })
    await payment(dee, kept, 'class_package', '50.00', at(705), { clientPackageId: planId })
    const duplicate = await purchase(dee, 'cross_location_add_on', '50.00', { status: 'paid', createdAt: at(706) })
    const paidTwice = await payment(dee, duplicate, 'class_package', '50.00', at(706), { clientPackageId: planId })

    assert.equal((await totalsOf(DUPLICATE_ADDON_MONTH)).net_sgd, 100, 'the studio holds both')

    await harness.db.update(schema.purchases).set({ status: 'refunded', amountPaidSgd: '0.00' }).where(eq(schema.purchases.id, duplicate))
    await harness.db
      .update(schema.stripePayments)
      .set({ status: 'refunded', refundedAt: at(708) })
      .where(eq(schema.stripePayments.id, paidTwice))
    assert.deepEqual(addOnRows(await ledger(DUPLICATE_ADDON_MONTH)), [
      [at(705).toISOString(), 50, false],
      [at(706).toISOString(), 50, true],
    ])
    assert.deepEqual(await totalsOf(DUPLICATE_ADDON_MONTH), {
      gross_sgd: 100,
      discounts_sgd: 0,
      refunds_sgd: 50,
      instructor_pay_sgd: 0,
      net_sgd: 50,
    })
  })

  test('FIN-82 an Add-On staff attach after the member’s own was refunded is listed on the day staff recorded it, not the plan’s, and one staff only correct is not counted twice', async () => {
    const lee = await member('lee')
    const planPurchase = await purchase(lee, 'class_package', '300.00', { status: 'paid', createdAt: at(801) })
    const planId = await plan(lee, at(801), '300.00', { unlimited: true, addOn: '40.00', purchaseId: planPurchase })
    const own = await purchase(lee, 'cross_location_add_on', '40.00', { status: 'paid', createdAt: at(810) })
    const ownPayment = await payment(lee, own, 'class_package', '40.00', at(810), { clientPackageId: planId })

    await setAddOn(lee, planId, 45)
    assert.deepEqual(addOnRows(await ledger(ATTACHED_ADDON_MONTH)), [[at(810).toISOString(), 45, false]], 'the sale, once, as staff corrected it')

    await harness.db.update(schema.purchases).set({ status: 'refunded', amountPaidSgd: '0.00' }).where(eq(schema.purchases.id, own))
    await harness.db
      .update(schema.stripePayments)
      .set({ status: 'refunded', refundedAt: at(812) })
      .where(eq(schema.stripePayments.id, ownPayment))
    await setAddOn(lee, planId, null)
    assert.deepEqual(addOnRows(await ledger(ATTACHED_ADDON_MONTH)), [[at(810).toISOString(), 40, true]])

    // The same price again, taken at the counter this time, days after the plan was sold.
    harness.clock.set(at(815))
    try {
      await setAddOn(lee, planId, 40)
    } finally {
      harness.clock.reset()
    }
    const l = await ledger(ATTACHED_ADDON_MONTH)
    assert.deepEqual(addOnRows(l), [
      [at(810).toISOString(), 40, true],
      [at(815).toISOString(), 40, false],
    ])
    assert.equal(new Set(l.rows.map(r => `${r.kind}:${r.id}`)).size, l.rows.length, 'every row can be told apart')
    assert.deepEqual(l.totals, { gross_sgd: 380, discounts_sgd: 0, refunds_sgd: 40, instructor_pay_sgd: 0, net_sgd: 340 })
  })

  test('FIN-74 a permanently deleted member’s sales, Refund, Merch Order and corporate sale stay in Finance, in the same figures, naming nobody', async () => {
    const sol = await member('sol')
    const salePurchase = await purchase(sol, 'class_package', '120.00', { status: 'paid', createdAt: at(102) })
    await payment(sol, salePurchase, 'class_package', '120.00', at(102))
    const sale = await plan(sol, at(102), '120.00', { purchaseId: salePurchase })
    const refundedPurchase = await purchase(sol, 'class_package', '80.00', { status: 'refunded', createdAt: at(103) })
    const refund = await payment(sol, refundedPurchase, 'class_package', '80.00', at(103), { refundedAt: at(110) })
    const refundedSale = await plan(sol, at(103), '80.00', { purchaseId: refundedPurchase, active: false })
    const [merch] = await harness.db
      .insert(schema.merchOrders)
      .values({ tenantId, clientId: sol, title: `Mat ${run}`, amountSgd: '25.00', stripePaymentIntentId: intent(), createdAt: at(104) })
      .returning({ id: schema.merchOrders.id })
    const corporatePurchase = await purchase(sol, 'corporate_package', '500.00', { status: 'paid', createdAt: at(105) })
    const corporate = await payment(sol, corporatePurchase, 'corporate_package', '500.00', at(105))

    const rowKeys = (l: Ledger) => l.rows.map(r => `${r.kind}:${r.id}`).sort()
    const expected = [
      `purchase:${sale}`,
      `purchase:${refundedSale}`,
      `refund:${refund}`,
      `merch:${merch!.id}`,
      `corporate:${corporate}`,
    ].sort()
    // Gross 120 + 80 + 25 + 500; the 80 refunded on day 110.
    const totals = { gross_sgd: 725, discounts_sgd: 0, refunds_sgd: 80, instructor_pay_sgd: 0, net_sgd: 645 }

    const beforeDeletion = await ledger(DELETED_MONTH)
    assert.deepEqual(rowKeys(beforeDeletion), expected)
    assert.deepEqual(beforeDeletion.totals, totals)

    const res = await harness.app.request(`/api/v1/portal/admin/clients/${sol}/permanently`, { method: 'DELETE', headers: admin })
    assert.equal(res.status, 200, await res.text())

    const afterDeletion = await ledger(DELETED_MONTH)
    assert.deepEqual(rowKeys(afterDeletion), expected, 'every row is still listed')
    assert.deepEqual(afterDeletion.totals, totals, 'a closed month does not restate itself')
    assert.ok(afterDeletion.rows.every(r => r.user_name === null), 'and none of them names the member')
  })

  test('FIN-76, FIN-167 a permanently deleted member’s workshop tickets stay in Finance, in the same figures and under the workshop’s Location, while their bookings go', async () => {
    const ivy = await member('ivy')
    const [staffRow] = await harness.db
      .select({ id: schema.staffUsers.id })
      .from(schema.staffUsers)
      .where(eq(schema.staffUsers.email, emailFor('admin')))
    const [workshop] = await harness.db
      .insert(schema.workshops)
      .values({ tenantId, name: `Reconcile workshop ${run}`, locationId, createdByStaffId: staffRow!.id })
      .returning({ id: schema.workshops.id })
    made.workshops.push(workshop!.id)
    const [tier] = await harness.db
      .insert(schema.workshopTiers)
      .values({ tenantId, workshopId: workshop!.id, name: 'Full', regularPriceSgd: '90.00', ord: 1 })
      .returning({ id: schema.workshopTiers.id })
    const [code] = await harness.db
      .insert(schema.promoCodes)
      .values({
        tenantId,
        code: PROMO_CODE,
        label: `Reconcile code ${run}`,
        kind: 'amount',
        amountOffSgd: '9.00',
        appliesToAll: true,
        createdByStaffId: staffRow!.id,
      })
      .returning({ id: schema.promoCodes.id })

    const ticket = async (list: string, paid: string, bookedAt: Date, opts: { purchaseId?: string; promoCodeId?: string } = {}) => {
      await harness.db.insert(schema.bookings).values({
        tenantId,
        clientId: ivy,
        kind: 'workshop',
        workshopId: workshop!.id,
        workshopTierId: tier!.id,
        listPriceSgd: list,
        amountPaidSgd: paid,
        appliedPromoCodeId: opts.promoCodeId ?? null,
        purchaseId: opts.purchaseId ?? null,
        bookedAt,
        qrToken: `rec-${randomUUID()}`,
        code: `RC-${randomUUID().slice(0, 6).toUpperCase()}`,
      })
    }
    // Sold here with a Promo Code; sold here and refunded; and one brought over
    // from the studio's old system, whose booking has no Purchase behind it.
    const sold = await purchase(ivy, 'workshop', '81.00', { status: 'paid', createdAt: at(402) })
    await payment(ivy, sold, 'workshop', '81.00', at(402))
    await ticket('90.00', '81.00', at(402), { purchaseId: sold, promoCodeId: code!.id })
    const returned = await purchase(ivy, 'workshop', '50.00', { status: 'refunded', createdAt: at(403) })
    await payment(ivy, returned, 'workshop', '50.00', at(403), { refundedAt: at(409) })
    await ticket('50.00', '50.00', at(403), { purchaseId: returned })
    await ticket('70.00', '65.00', at(404))

    // The rows as a bookkeeper reads them: everything but whose they were, and
    // the row's own key, which was the deleted booking's. Who processed each is
    // still said, without the member's name.
    const read = (l: Ledger) =>
      l.rows
        .map(({ id: _id, user_name: _name, client_id: _client, processed_by, ...figures }) => ({
          ...figures,
          processed_by: [processed_by!.by, processed_by!.staff_id],
        }))
        .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
    const totals = { gross_sgd: 210, discounts_sgd: 14, refunds_sgd: 50, instructor_pay_sgd: 0, net_sgd: 146 }
    const atLocation = { ...TICKET_MONTH, location: locationId }

    const before = await ledger(TICKET_MONTH)
    const beforeAtLocation = await ledger(atLocation)
    assert.equal(before.rows.length, 4, 'three tickets and a Refund')
    assert.deepEqual(before.totals, totals)
    assert.equal(beforeAtLocation.rows.length, 4, 'the tickets, and the Refund of one, sit under the workshop’s Location')

    const res = await harness.app.request(`/api/v1/portal/admin/clients/${ivy}/permanently`, { method: 'DELETE', headers: admin })
    assert.equal(res.status, 200, await res.text())

    const afterDeletion = await ledger(TICKET_MONTH)
    assert.deepEqual(read(afterDeletion), read(before), 'every ticket is still listed as it was')
    assert.deepEqual(afterDeletion.totals, totals, 'a closed month does not restate itself')
    assert.deepEqual(read(await ledger(atLocation)), read(beforeAtLocation), 'and still under the workshop’s Location')
    assert.ok(afterDeletion.rows.every(r => r.user_name === null), 'none of them names the member')
    assert.ok(before.rows.every(r => r.client_id === ivy), 'each led to the member’s page')
    assert.ok(afterDeletion.rows.every(r => r.client_id === null), 'and none leads to a page that is gone')

    // The retention rule still holds: the bookings are gone, so no roster, seat
    // count or attendance has a nameless place in it, and nothing kept is theirs.
    const bookingsLeft = await harness.db
      .select({ id: schema.bookings.id })
      .from(schema.bookings)
      .where(eq(schema.bookings.workshopId, workshop!.id))
    assert.deepEqual(bookingsLeft, [])
    const kept = await harness.db.execute(
      sql`SELECT * FROM purchases WHERE id IN ${[sold, returned]} OR metadata->'workshop_ticket'->>'workshop_id' = ${workshop!.id}`,
    )
    assert.equal(kept.length, 3)
    for (const row of kept) {
      const text = JSON.stringify(row)
      for (const personal of [ivy, `ivy ${run}`, emailFor('ivy'), '+6580000000']) {
        assert.ok(!text.includes(personal), `a kept Purchase still holds ${personal}: ${text}`)
      }
    }
  })

  test('FIN-77 a workshop sale of a member deleted before their tickets were kept is listed off its Purchase', async () => {
    // As such a deletion left it: no booking, no member, and nothing in the
    // metadata. The lines still say what it was priced at and sold for.
    const [row] = await harness.db
      .insert(schema.purchases)
      .values({
        tenantId,
        clientId: null,
        kind: 'workshop',
        totalSgd: '81.00',
        amountPaidSgd: '81.00',
        status: 'paid',
        settledAt: at(505),
        createdAt: at(504),
        metadata: {},
        lines: [
          { description: 'Breathwork day', quantity: 1, listPriceSgd: '90.00', discountSgd: '9.00', discounts: [], amountSgd: '81.00' },
        ],
      })
      .returning({ id: schema.purchases.id })
    made.purchases.push(row!.id)

    const l = await ledger(OLDER_DELETION_MONTH)
    const ticket = only(l, row!.id, 'workshop_ticket')
    assert.equal(ticket.occurred_at, at(505).toISOString())
    assert.equal(ticket.variant, 'Breathwork day')
    assert.deepEqual([ticket.list_price_sgd, ticket.paid_sgd, ticket.discount_sgd], [90, 81, 9])
    assert.equal(ticket.user_name, null)
    assert.deepEqual(l.totals, { gross_sgd: 90, discounts_sgd: 9, refunds_sgd: 0, instructor_pay_sgd: 0, net_sgd: 81 })
  })

  test('FIN-83 a Refund sits under its sale’s Location, so a Location’s Net has the return taken off; one of a sale with no Location stays Unattributed', async () => {
    const lee = await member('lee-refunds')
    // A plan with a Home Location, refunded in full.
    const planPurchase = await purchase(lee, 'class_package', '200.00', { status: 'refunded', createdAt: at(902) })
    const planRefund = await payment(lee, planPurchase, 'class_package', '200.00', at(902), { refundedAt: at(910) })
    await plan(lee, at(902), '200.00', { unlimited: true, purchaseId: planPurchase, active: false })
    // A plan kept, whose Add-On was bought on its own and refunded on its own.
    const keptPurchase = await purchase(lee, 'class_package', '300.00', { status: 'paid', createdAt: at(903) })
    await payment(lee, keptPurchase, 'class_package', '300.00', at(903))
    const kept = await plan(lee, at(903), '300.00', { unlimited: true, addOn: '40.00', purchaseId: keptPurchase })
    const addOnPurchase = await purchase(lee, 'cross_location_add_on', '40.00', { status: 'refunded', createdAt: at(904) })
    const addOnRefund = await payment(lee, addOnPurchase, 'class_package', '40.00', at(904), {
      clientPackageId: kept,
      refundedAt: at(911),
    })
    // A credit pack names no Location, so neither does its Refund.
    const packPurchase = await purchase(lee, 'class_package', '90.00', { status: 'refunded', createdAt: at(905) })
    const packRefund = await payment(lee, packPurchase, 'class_package', '90.00', at(905), { refundedAt: at(912) })
    await plan(lee, at(905), '90.00', { purchaseId: packPurchase, active: false })
    // Sold before the studio came to the platform: refunded with no payment here.
    const migrated = await purchase(lee, 'class_package', '70.00', { status: 'refunded', createdAt: at(906) })
    await harness.db.update(schema.purchases).set({ refundedAt: at(913) }).where(eq(schema.purchases.id, migrated))
    await plan(lee, at(906), '70.00', { unlimited: true, purchaseId: migrated, active: false })

    const here = await ledger({ ...REFUND_LOCATION_MONTH, location: locationId })
    for (const [id, amount] of [[planRefund, -200], [addOnRefund, -40], [migrated, -70]] as const) {
      const row = only(here, id, 'refund')
      assert.equal(row.location_id, locationId)
      assert.equal(row.paid_sgd, amount)
    }
    assert.equal(rowsOf(here, packRefund).length, 0)
    // Sold 200 + 300 + 40 + 70, returned 200 + 40 + 70: only the plan kept is left.
    assert.deepEqual(here.totals, { gross_sgd: 610, discounts_sgd: 0, refunds_sgd: 310, instructor_pay_sgd: 0, net_sgd: 300 })

    const nowhere = await ledger({ ...REFUND_LOCATION_MONTH, location: 'unattributed' })
    assert.equal(only(nowhere, packRefund, 'refund').location_id, null)
    assert.deepEqual(nowhere.totals, { gross_sgd: 90, discounts_sgd: 0, refunds_sgd: 90, instructor_pay_sgd: 0, net_sgd: 0 })
  })

  test('FIN-78 the CSV export starts with a UTF-8 byte-order mark, so Excel reads its names and dashes as written', async () => {
    const res = await harness.app.request(`/api/v1/portal/admin/finance/export?${new URLSearchParams(PLAN_MONTH)}`, { headers: admin })
    assert.equal(res.status, 200)
    const bytes = new Uint8Array(await res.arrayBuffer())
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf])
    assert.equal(new TextDecoder().decode(bytes.slice(3, 12)), 'Date,Time', 'then the header, once')
  })

  test('FIN-75 a part payment returned while its Purchase was still open is no Refund once the Purchase is paid in full', async () => {
    const kai = await member('kai')
    // Part-paid by one card on day 202, that card given back from the provider's
    // dashboard on day 204 while the Purchase was still open (it then counts for
    // nothing towards the Balance, PAY-62), and the whole price paid by another
    // card on day 206, which settled it and granted the plan.
    const partPaid = await purchase(kai, 'class_package', '200.00', { status: 'paid', createdAt: at(201), settledAt: at(206) })
    const returned = await payment(kai, partPaid, 'class_package', '80.00', at(202), { refundedAt: at(204) })
    await payment(kai, partPaid, 'class_package', '200.00', at(206))
    const sale = await plan(kai, at(206), '200.00', { purchaseId: partPaid })

    const l = await ledger(PART_PAID_MONTH)
    assert.deepEqual(rowsOf(l, returned).map(r => [r.kind, r.paid_sgd]), [['fee', null]], 'the money went back before the sale existed: it was never revenue, only a fee')
    const row = only(l, sale, 'purchase')
    assert.equal(row.paid_sgd, 200)
    assert.equal(row.refunded, false, 'the sale itself was never refunded')
    assert.deepEqual(l.totals, { gross_sgd: 200, discounts_sgd: 0, refunds_sgd: 0, instructor_pay_sgd: 0, net_sgd: 200 })
    assert.deepEqual(
      (await overviewOf(PART_PAID_MONTH)).revenue_by_payment,
      { stripe_sgd: 200, not_stripe_sgd: 0, not_stripe: [] },
      'nor is the card given back any of what paid for it',
    )
  })

  test('FIN-129, FIN-130 Revenue splits into what went through Stripe and what did not, payment by payment, and each line equals the rows its filter lists', async () => {
    const lee = await member('paid-through')
    const day = (n: number) => at(1000 + n)
    const sale = async (n: number, price: string, refunded = false) => {
      const id = await purchase(lee, 'class_package', price, { status: refunded ? 'refunded' : 'paid', createdAt: day(n) })
      return { id, plan: await plan(lee, day(n), price, { purchaseId: id }) }
    }
    const pays = (sold: { id: string }, n: number, amount: string, opts: Parameters<typeof payment>[5]) =>
      payment(lee, sold.id, 'class_package', amount, day(n), opts)

    // A S$300 plan with a S$60 Add-On, one Purchase: S$200 by card through Stripe, the other S$160 by PayNow to the studio.
    const both = await purchase(lee, 'class_package', '360.00', { status: 'paid', createdAt: day(1) })
    const bothPlan = await plan(lee, day(1), '300.00', { unlimited: true, addOn: '60.00', purchaseId: both })
    await pays({ id: both }, 1, '200.00', { method: 'card' })
    await payment(lee, both, 'class_package', '160.00', new Date(day(1).getTime() + HOUR), { provider: 'paynow', method: 'paynow' })
    // PayNow that Stripe took is Stripe's, whatever the method is called, and so is a method never read.
    await pays(await sale(2, '100.00'), 2, '100.00', { method: 'paynow' })
    await pays(await sale(3, '15.00'), 3, '15.00', {})
    // Taken at the desk; sold before the studio came to the platform; and one nothing says how.
    await pays(await sale(4, '50.00'), 4, '50.00', { provider: 'manual', method: 'cash' })
    const older = await sale(5, '70.00')
    await harness.db.update(schema.purchases).set({ offlineMethod: 'bank_transfer' }).where(eq(schema.purchases.id, older.id))
    const unknown = await sale(6, '40.00')
    // Refunded whole, and in part: each off the side it was paid on.
    await pays(await sale(7, '120.00', true), 7, '120.00', { method: 'card', refundedAt: day(8) })
    await pays(await sale(9, '90.00'), 9, '90.00', {
      provider: 'paynow',
      method: 'paynow',
      partRefunds: [{ at: day(10).toISOString(), amount_sgd: '20.00' }],
    })

    const all = await ledger(PAID_THROUGH_MONTH)
    assert.deepEqual(only(all, bothPlan, 'purchase').paid_through, [
      { through: 'stripe', method: 'card', in_app: true, amount_sgd: 200 },
      { through: 'not_stripe', method: 'paynow', in_app: true, amount_sgd: 100 },
    ])
    assert.deepEqual(only(all, bothPlan, 'addon').paid_through, [{ through: 'not_stripe', method: 'paynow', in_app: true, amount_sgd: 60 }])
    for (const r of all.rows) {
      assert.equal(Math.round(r.paid_through.reduce((s, p) => s + p.amount_sgd, 0) * 100), Math.round((r.paid_sgd ?? 0) * 100), r.id)
    }

    const o = await overviewOf(PAID_THROUGH_MONTH)
    assert.equal(o.revenue_sgd, 705, '845 sold less 140 refunded')
    assert.equal(o.totals.net_sgd, o.revenue_sgd - o.totals.instructor_pay_sgd)
    assert.deepEqual(o.revenue_by_payment, {
      stripe_sgd: 315,
      not_stripe_sgd: 390,
      not_stripe: [
        { method: 'paynow', amount_sgd: 230 },
        { method: 'bank_transfer', amount_sgd: 70 },
        { method: 'cash', amount_sgd: 50 },
        { method: null, amount_sgd: 40 },
      ],
    })

    const net = async (query: Record<string, string>) => (await ledger({ ...PAID_THROUGH_MONTH, ...query })).net_sgd
    assert.equal(await net({}), 705)
    assert.equal(await net({ through: 'stripe' }), 315)
    assert.equal(await net({ through: 'not_stripe' }), 390)
    assert.equal(await net({ through: 'not_stripe', method: 'paynow' }), 230)
    assert.equal(await net({ through: 'not_stripe', method: 'card' }), 0, 'the part-Stripe sale’s card was Stripe’s')
    assert.equal(await net({ through: 'not_recorded' }), 40)
    assert.deepEqual((await ledger({ ...PAID_THROUGH_MONTH, through: 'not_recorded' })).rows.map(r => r.id), [unknown.plan])

    // A sale paid both ways is listed under both, whole, and only its own part is counted in each.
    const stripe = await ledger({ ...PAID_THROUGH_MONTH, through: 'stripe' })
    assert.equal(only(stripe, bothPlan, 'purchase').paid_sgd, 300)
    assert.deepEqual([stripe.in_sgd, stripe.out_sgd], [435, 120])

    const unknownSide = await harness.app.request('/api/v1/portal/admin/finance?through=paypal', { headers: admin })
    assert.equal(unknownSide.status, 400)
  })

  test('FIN-161 each payment choice lists its own rows, in the app or outside it, and the two halves add up to Revenue', async () => {
    const sam = await member('paid-where')
    const day = (n: number) => at(1500 + n)
    const ids: Record<string, string> = {}
    const sale = async (what: string, n: number, price: string, payments: [string, Parameters<typeof payment>[5] & { wallet?: string }][], offline?: string) => {
      const id = await purchase(sam, 'class_package', price, { status: 'paid', createdAt: day(n) })
      ids[what] = await plan(sam, day(n), price, { purchaseId: id })
      // An hour apart: a sale's methods are listed in the order they were paid.
      for (const [i, [amount, { wallet, ...opts }]] of payments.entries()) {
        const paymentId = await payment(sam, id, 'class_package', amount, new Date(day(n).getTime() + i * HOUR), opts)
        if (wallet) await harness.db.update(schema.stripePayments).set({ wallet }).where(eq(schema.stripePayments.id, paymentId))
      }
      if (offline) await harness.db.update(schema.purchases).set({ offlineMethod: offline as 'cash' }).where(eq(schema.purchases.id, id))
    }
    await sale('card in the app', 1, '100.00', [['100.00', { method: 'card', fee: '3.90' }]])
    await sale('Apple Pay in the app', 2, '50.00', [['50.00', { method: 'card', wallet: 'apple_pay', fee: '2.20' }]])
    await sale('GrabPay in the app', 3, '11.00', [['11.00', { method: 'grabpay' }]])
    await sale('a method Stripe never told', 4, '12.00', [['12.00', {}]])
    await sale('PayNow confirmed in the app', 5, '80.00', [['80.00', { provider: 'paynow', method: 'paynow', partRefunds: [{ at: day(20).toISOString(), amount_sgd: '30.00' }] }]])
    await sale('PayNow at the desk', 6, '70.00', [['70.00', { provider: 'manual', method: 'paynow' }]])
    await sale('cash at the desk', 7, '20.00', [['20.00', { provider: 'manual', method: 'cash' }]])
    await sale('a transfer at the desk', 8, '30.00', [['30.00', { provider: 'manual', method: 'bank_transfer' }]])
    await sale('a card at the desk', 9, '40.00', [['40.00', { provider: 'manual', method: 'card' }]])
    await sale('an old card', 10, '41.00', [], 'card')
    await sale('an old PayNow', 11, '42.00', [], 'paynow')
    await sale('old, paid several ways', 12, '43.00', [], 'other')
    await sale('old, and nothing says how', 13, '44.00', [])
    await sale('part each way', 14, '90.00', [['60.00', { method: 'card', fee: '2.50' }], ['30.00', { provider: 'manual', method: 'cash' }]])
    await sale('free', 15, '0.00', [])

    const all = await ledger(PAID_WHERE_MONTH)
    const name = new Map(Object.entries(ids).map(([what, id]) => [id, what]))
    const asked = async (query: Record<string, string>) => {
      const l = await ledger({ ...PAID_WHERE_MONTH, ...query })
      return { rows: l.rows.filter(r => r.kind === 'purchase').map(r => name.get(r.id)).sort(), refunds: l.rows.filter(r => r.kind === 'refund').length, revenue: l.revenue_sgd, fees: l.stripe_fees_sgd }
    }
    const IN_APP = ['Apple Pay in the app', 'GrabPay in the app', 'PayNow confirmed in the app', 'a method Stripe never told', 'card in the app', 'part each way']
    const OUTSIDE = ['PayNow at the desk', 'a card at the desk', 'a transfer at the desk', 'an old PayNow', 'an old card', 'cash at the desk', 'old, and nothing says how', 'old, paid several ways', 'part each way']
    assert.deepEqual(await asked({ through: 'in_app' }), { rows: IN_APP, refunds: 1, revenue: 283, fees: 8.6 })
    assert.deepEqual(await asked({ through: 'in_app', method: 'card' }), { rows: ['Apple Pay in the app', 'card in the app', 'part each way'], refunds: 0, revenue: 210, fees: 8.6 })
    assert.deepEqual(await asked({ through: 'in_app', method: 'paynow' }), { rows: ['PayNow confirmed in the app'], refunds: 1, revenue: 50, fees: 0 })
    assert.deepEqual(await asked({ through: 'outside' }), { rows: OUTSIDE, refunds: 0, revenue: 360, fees: 0 })
    assert.deepEqual(await asked({ through: 'outside', method: 'paynow' }), { rows: ['PayNow at the desk', 'an old PayNow'], refunds: 0, revenue: 112, fees: 0 })
    assert.deepEqual(await asked({ through: 'outside', method: 'cash' }), { rows: ['cash at the desk', 'part each way'], refunds: 0, revenue: 50, fees: 0 })
    assert.deepEqual(await asked({ through: 'outside', method: 'bank_transfer' }), { rows: ['a transfer at the desk'], refunds: 0, revenue: 30, fees: 0 })
    assert.deepEqual(await asked({ through: 'outside', method: 'card' }), { rows: ['a card at the desk', 'an old card'], refunds: 0, revenue: 81, fees: 0 })

    // The halves add up to the whole, which is the summary's.
    const o = await overviewOf(PAID_WHERE_MONTH)
    assert.equal(all.revenue_sgd, 283 + 360)
    assert.deepEqual([o.revenue_sgd, o.stripe_fees_sgd], [all.revenue_sgd, 8.6])
    assert.equal(o.revenue_by_payment.stripe_sgd + o.revenue_by_payment.not_stripe_sgd, 283 + 360)

    // A row says where it was paid; a sale paid both ways says both, and a free one nothing.
    const where = (what: string) => only(all, ids[what]!, 'purchase').paid_where
    for (const what of IN_APP.slice(0, -1)) assert.equal(where(what), 'in_app', what)
    for (const what of OUTSIDE.slice(0, -1)) assert.equal(where(what), 'outside', what)
    assert.deepEqual([where('part each way'), where('free')], ['both', null])
    assert.equal(all.rows.find(r => r.kind === 'refund')!.paid_where, 'in_app', 'a refund goes back the way it came')

    const res = await harness.app.request(`/api/v1/portal/admin/finance/export?${new URLSearchParams({ ...PAID_WHERE_MONTH, through: 'outside' })}`, { headers: admin })
    const [header, ...lines] = (await res.text()).replace(/^\uFEFF/, '').split('\r\n')
    const at_ = header!.split(',').indexOf('Paid with')
    assert.equal(header!.split(',')[at_ + 1], 'Paid in the app or outside')
    assert.deepEqual(
      lines.map(l => l.split(',').slice(at_, at_ + 2).join(': ')).sort(),
      ['Bank transfer', 'Card', 'Card', 'Cash', 'Not recorded', 'Other', 'PayNow', 'PayNow'].map(m => `${m}: Outside the app`).concat('Card + Cash: In the app and outside').sort(),
    )

    assert.equal(all.card_outside, true)
    const { cardOutside } = await import('../services/finance/card-outside')
    assert.equal(await cardOutside(randomUUID()), false, 'a studio that never took one')
  })

  test('FIN-144 what Stripe kept is an expense on the day it was paid: once a payment, kept on a Refund, said to be missing where it is, and there without a sale too', async () => {
    const fay = await member('fees')
    const day = (n: number) => at(1100 + n)
    const paidFor = async (n: number, price: string, status: 'paid' | 'refunded' = 'paid') => {
      const id = await purchase(fay, 'class_package', price, { status, createdAt: day(n) })
      return { id, plan: await plan(fay, day(n), price, { purchaseId: id }) }
    }
    // One payment for a plan and its Add-On: its fee is split between them and counted once.
    const both = await purchase(fay, 'class_package', '360.00', { status: 'paid', createdAt: day(1) })
    const bothPlan = await plan(fay, day(1), '300.00', { unlimited: true, addOn: '60.00', purchaseId: both })
    await payment(fay, both, 'class_package', '360.00', day(1), { method: 'card', fee: '12.74' })
    // Refunded: Stripe keeps its fee. Not recorded: said, never nought. Not through Stripe: no fee at all.
    const back = await paidFor(2, '100.00', 'refunded')
    await payment(fay, back.id, 'class_package', '100.00', day(2), { method: 'card', fee: '3.90', refundedAt: day(5) })
    const unread = await paidFor(3, '50.00')
    await payment(fay, unread.id, 'class_package', '50.00', day(3), { method: 'card' })
    const desk = await paidFor(4, '80.00')
    await payment(fay, desk.id, 'class_package', '80.00', day(4), { provider: 'manual', method: 'cash' })
    // One card of a part payment, given back while the Purchase was open: no sale, and Stripe was paid for it.
    const open = await purchase(fay, 'class_package', '200.00', { status: 'paid', createdAt: day(6), settledAt: day(9) })
    const lone = await payment(fay, open, 'class_package', '70.00', day(6), { method: 'card', fee: '2.88', refundedAt: day(7) })
    await payment(fay, open, 'class_package', '200.00', day(9), { provider: 'manual', method: 'cash' })
    const settled = await plan(fay, day(9), '200.00', { purchaseId: open })

    const l = await ledger(FEES_MONTH)
    assert.deepEqual([only(l, bothPlan, 'purchase').stripe_fee_sgd, only(l, bothPlan, 'addon').stripe_fee_sgd], [10.62, 2.12])
    assert.equal(only(l, back.plan, 'purchase').stripe_fee_sgd, 3.9)
    assert.deepEqual([only(l, unread.plan, 'purchase').stripe_fee_sgd, only(l, unread.plan, 'purchase').stripe_fees_missing], [null, 1])
    assert.deepEqual([only(l, desk.plan, 'purchase').stripe_fee_sgd, only(l, desk.plan, 'purchase').stripe_fees_missing], [null, 0])
    assert.equal(only(l, settled, 'purchase').stripe_fee_sgd, null)
    const fee = only(l, lone, 'fee')
    assert.deepEqual([fee.type, fee.occurred_at, fee.paid_sgd, fee.stripe_fee_sgd], ['stripe_fee', day(6).toISOString(), null, 2.88])

    const o = await overviewOf(FEES_MONTH)
    for (const said of [l, o]) {
      assert.deepEqual(
        [said.revenue_sgd, said.stripe_fees_sgd, said.stripe_fees_missing, said.expenses_sgd, said.profit_sgd, said.net_sgd],
        [690, 19.52, 1, 19.52, 670.48, 690],
      )
    }
    // The fee is Stripe's, so it is all on that side.
    const through = async (side: string) => (await ledger({ ...FEES_MONTH, through: side })).stripe_fees_sgd
    assert.deepEqual([await through('stripe'), await through('not_stripe')], [19.52, 0])
  })

  test('FIN-144 a sale whose amount staff corrected down keeps the whole of its fee, and the rows through Stripe add up to the summary’s', async () => {
    const gil = await member('corrected-fee')
    const sold = await purchase(gil, 'class_package', '360.00', { status: 'paid', createdAt: at(1301) })
    const planId = await plan(gil, at(1301), '300.00', { unlimited: true, addOn: '60.00', purchaseId: sold })
    await payment(gil, sold, 'class_package', '360.00', at(1301), { method: 'card', fee: '12.74' })
    await setAddOn(gil, planId, 0)
    // And one corrected to nothing at all.
    const nothing = await purchase(gil, 'class_package', '50.00', { status: 'paid', createdAt: at(1302) })
    const free = await plan(gil, at(1302), '50.00', { purchaseId: nothing })
    await payment(gil, nothing, 'class_package', '50.00', at(1302), { method: 'card', fee: '2.20' })
    await harness.db.update(schema.clientPackages).set({ amountPaidSgd: '0.00' }).where(eq(schema.clientPackages.id, free))

    const o = await overviewOf(CORRECTED_FEE_MONTH)
    assert.equal(o.stripe_fees_sgd, 14.94)
    const through = await ledger({ ...CORRECTED_FEE_MONTH, through: 'stripe' })
    assert.equal(through.stripe_fees_sgd, o.stripe_fees_sgd, 'the line, and the rows it opens')
    assert.equal(through.revenue_sgd, o.revenue_by_payment.stripe_sgd)
    assert.equal(only(through, planId, 'purchase').stripe_fee_sgd, 12.74)
    assert.equal(only(through, free, 'purchase').stripe_fee_sgd, 2.2)
  })

  test('FIN-144 a payment given back before its sale settled is counted as missing a fee until one is recorded', async () => {
    const hal = await member('returned-fee')
    const sold = await purchase(hal, 'class_package', '90.00', { status: 'paid', createdAt: at(1401), settledAt: at(1405) })
    const back = await payment(hal, sold, 'class_package', '40.00', at(1401), { method: 'card', refundedAt: at(1403) })
    // Taken by the studio itself: no fee, and none missing.
    await payment(hal, sold, 'class_package', '40.00', at(1402), { provider: 'paynow', method: 'paynow', refundedAt: at(1403) })
    await payment(hal, sold, 'class_package', '90.00', at(1405), { provider: 'manual', method: 'cash' })
    await plan(hal, at(1405), '90.00', { purchaseId: sold })

    const figures = async () => {
      const [o, l] = [await overviewOf(RETURNED_FEE_MONTH), await ledger({ ...RETURNED_FEE_MONTH, through: 'stripe' })]
      assert.deepEqual([l.stripe_fees_sgd, l.stripe_fees_missing], [o.stripe_fees_sgd, o.stripe_fees_missing])
      return [o.stripe_fees_sgd, o.stripe_fees_missing, o.profit_sgd, l.rows.map(r => [r.kind, r.id])]
    }
    assert.deepEqual(await figures(), [0, 1, 90, [['fee', back]]])
    const fee = async (sgd: string) => harness.db.update(schema.stripePayments).set({ feeSgd: sgd }).where(eq(schema.stripePayments.id, back))
    await fee('1.86')
    assert.deepEqual(await figures(), [1.86, 0, 88.14, [['fee', back]]])
    await fee('0.00')
    assert.deepEqual(await figures(), [0, 0, 90, []], 'Stripe charged nothing for it')
  })

  test('FIN-146 the export has each sale’s receipt number, how much went through Stripe, its fee and who added it', async () => {
    const ivy = await member('export')
    const bought = await purchase(ivy, 'class_package', '150.00', { status: 'paid', createdAt: at(1201) })
    await plan(ivy, at(1201), '150.00', { purchaseId: bought })
    await payment(ivy, bought, 'class_package', '100.00', at(1201), { method: 'card', fee: '3.90' })
    await payment(ivy, bought, 'class_package', '50.00', at(1201, 11), { provider: 'paynow', method: 'paynow' })
    const number = `R-${run}`
    await harness.db.insert(schema.receipts).values({
      tenantId, purchaseId: bought, clientId: ivy, number: 900000 + Math.floor(Math.random() * 90000), displayNumber: number,
      sellerName: 'Fixture', kind: 'class_package', lines: [], subtotalSgd: '150.00', discountSgd: '0.00', totalSgd: '150.00',
    })
    const [staff] = await harness.db.select({ id: schema.staffUsers.id, name: schema.staffUsers.name }).from(schema.staffUsers).where(eq(schema.staffUsers.email, emailFor('admin')))
    await harness.db.insert(schema.auditLog).values({
      tenantId, actorStaffId: staff!.id, actorType: 'staff', action: 'package_added', targetTable: 'clients', targetId: ivy, payload: { purchaseId: bought },
    })

    assert.equal((await ledger(EXPORT_MONTH)).rows[0]!.receipt?.number, number)
    const res = await harness.app.request(`/api/v1/portal/admin/finance/export?${new URLSearchParams(EXPORT_MONTH)}`, { headers: admin })
    const [header, line, ...rest] = (await res.text()).replace(/^\uFEFF/, '').split('\r\n')
    assert.deepEqual(rest, [])
    assert.equal(header!.split(',').at(-1), 'Recorded by')
    const cells = Object.fromEntries(line!.split(',').map((cell, i) => [header!.split(',')[i]!, cell]))
    assert.deepEqual(
      ['Receipt no.', 'Customer', 'Paid with', 'Amount through Stripe', 'Amount not through Stripe', 'Amount', 'Stripe fee', 'Staff', 'Recorded by'].map(h => cells[h]),
      [number, `export ${run}`, 'Card + PayNow', '100', '50', '150', '3.9', 'Self-purchase', staff!.name],
    )
  })
})
