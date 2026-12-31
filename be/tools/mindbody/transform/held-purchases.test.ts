import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, validateConfig } from './config'
import { constraintViolations } from './constraints'
import { figuresOf } from './figures'
import { mapStudio } from './mapper'
import type { HoldingRow, OptionSaleRow, SaleMethodRow, SaleRow } from './readers'
import { readReports } from './transform'

/**
 * A live package or a spent trial that took money has a Purchase, as a past
 * package does (`sale-purchases.test.ts`), so Finance shows how it was paid.
 * From the outside: fixture reports and config in, archive rows and preflight
 * out. Every member and figure here is invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
/** A member with no sale of these options in the fixture. */
const ADA = '100000006'
const TWENTY = 'Class Pack - Bundle of 20'
const TEN = 'Class Pack -  Bundle of 10'
const PLAN = 'Unlimited 12'
const PASS = 'Riverside Studio Access'
const TABLE = { Cash: 'cash', 'Misc. (PayNow QR)': 'paynow' }

type Row = Record<string, any>
type Day = SaleRow['soldAt']
const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
const MARCH = day(2026, 3, 5)
const JUNE = day(2026, 6, 11)
const END = day(2090, 6, 1)
const many = (n: number) => ({ unlimited: false, count: n })
const unlimited = { unlimited: true, count: 0 }

const sale = (saleId: string, soldAt: Day, total: number, description = TWENTY): SaleRow => ({ clientId: ADA, saleId, soldAt, description, location: 'Main Hall', quantity: 1, total })
const bought = (activation: Day, paid: number, option = TWENTY, remaining: OptionSaleRow['remaining'] = many(20)): OptionSaleRow => ({
  client: 'Reuse, Ada',
  phone: '',
  option,
  activation,
  expiration: END,
  paid,
  remaining,
})
const holding = (firstActivation: Day, totalPaid: number, option = TWENTY, left: HoldingRow['remaining'] = many(20)): HoldingRow => ({
  clientId: ADA,
  serviceCategory: 'Class Bundles',
  option,
  firstActivation,
  lastExpiration: END,
  totalPaid,
  purchased: left,
  remaining: left,
  unbooked: left,
})
const paidBy = (saleId: string, methodLabel: string, amount: number): SaleMethodRow => ({ saleId, methodLabel, amount })

async function adas(
  more: { sales: SaleRow[]; optionSales: OptionSaleRow[]; holdings: HoldingRow[]; saleMethods?: SaleMethodRow[] },
  { purchases = true, paymentMethods = TABLE as Record<string, string> } = {},
) {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Row
  config.history = { from: '2026-01-01', purchases }
  config.paymentMethods = paymentMethods
  const { archive, ids, preflight } = mapStudio(
    {
      ...reports,
      // The fixture homes nobody at the other Location, where a pass would open nothing.
      retention: [...reports.retention, { ...reports.retention[0]!, id: ADA, location: '1' }],
      sales: [...reports.sales, ...more.sales],
      optionSales: [...reports.optionSales, ...more.optionSales],
      holdings: [...reports.holdings, ...more.holdings],
      saleMethods: more.saleMethods ?? [],
      salesByMonth: null,
    },
    validateConfig(config),
    TENANT,
  )
  const purchaseOf = new Map((archive.rows.purchases as Row[]).map(p => [p.id, p]))
  // Ada also holds a ClassPass in the fixture: the options named here are what each test gave her.
  const given = new Set(more.sales.map(s => s.description.replace(/\s+/g, ' ')))
  const names = new Map((archive.rows.class_packages as Row[]).map(c => [c.id, String(c.name).replace(/\s+/g, ' ')]))
  const live = (archive.rows.client_packages as Row[]).filter(
    p => p.client_id === ids.clients![ADA] && p.active && given.has(names.get(p.source_class_package_id) ?? ''),
  )
  assert.deepEqual(constraintViolations(archive), [])
  return { archive, preflight, live, bought: live.map(p => purchaseOf.get(p.purchase_id)) }
}
const said = (preflight: { schedule: string[] }, line: string) => assert.ok(preflight.schedule.includes(line), preflight.schedule.join(' | '))

test('a live package has its sale s Purchase, as a past one has, and is as it was but for that', async () => {
  const given = { sales: [sale('9100', MARCH, 400)], optionSales: [bought(MARCH, 400)], holdings: [holding(MARCH, 400)], saleMethods: [paidBy('9100', 'Cash', 400)] }
  const { archive, live, bought: purchases } = await adas(given)
  assert.equal(live.length, 1)
  assert.deepEqual(purchases, [
    {
      id: live[0]!.purchase_id,
      tenant_id: TENANT,
      client_id: live[0]!.client_id,
      kind: 'class_package',
      total_sgd: '400.00',
      amount_paid_sgd: '0.00',
      status: 'paid',
      settled_at: live[0]!.purchased_at,
      refunded_at: null,
      created_at: live[0]!.purchased_at,
      source_sale_id: '9100',
      offline_method: 'cash',
      offline_method_label: 'Cash',
    },
  ])
  const linked = (archive.rows.client_packages as Row[]).map(p => p.purchase_id).filter(Boolean)
  assert.equal(new Set(linked).size, linked.length, 'no two packages share one')
  assert.deepEqual(linked.sort(), (archive.rows.purchases as Row[]).map(p => p.id).sort(), 'and none is on no package')

  // The same ids on a rerun; and none at all where the studio imports no purchases.
  assert.equal((await adas(given)).live[0]!.purchase_id, live[0]!.purchase_id)
  const off = await adas(given, { purchases: false })
  assert.deepEqual(off.archive.rows.purchases, [])
  assert.deepEqual(off.live, live.map(p => ({ ...p, purchase_id: null })))
  // verify counts them: by the month sold and the method.
  assert.equal(figuresOf(archive).purchasesByMonth['2026-03']!['cash (Cash)'], 40000)
})

test('a spent trial that took money has a Purchase; a free one, and a live package given free, have none', async () => {
  const { archive, live, preflight } = await adas({ sales: [sale('9100', MARCH, 0)], optionSales: [bought(MARCH, 0)], holdings: [holding(MARCH, 0)] })
  assert.deepEqual(live.map(p => [p.complimentary, p.purchase_id]), [[true, null]])
  const purchaseOf = new Map((archive.rows.purchases as Row[]).map(p => [p.id, p]))
  const trials = (archive.rows.client_packages as Row[]).filter(p => p.is_trial && !p.active)
  const paid = trials.filter(p => Number(p.amount_paid_sgd) > 0 && p.purchase_id)
  assert.ok(paid.length > 0, 'the fixture has one whose sale is known')
  for (const p of paid) assert.equal(purchaseOf.get(p.purchase_id)!.total_sgd, p.amount_paid_sgd)
  for (const p of archive.rows.client_packages as Row[]) if (Number(p.amount_paid_sgd) === 0) assert.equal(p.purchase_id, null)
  assert.ok(preflight.schedule.some(n => /^packages: \d+ paid live package\(s\) and spent trial\(s\), [\d.]+ in all, have no sale in Big Spenders, so have no purchase/.test(n)))
})

test('one holding of several sales has one Purchase naming each, paid the ways they all were', async () => {
  // Mindbody shows 40 left and the register 25, so it stays one holding of two sales.
  const two = {
    sales: [sale('9101', JUNE, 420), sale('9100', MARCH, 400)],
    optionSales: [bought(MARCH, 400, TWENTY, many(5)), bought(JUNE, 420)],
    holdings: [holding(MARCH, 820, TWENTY, many(40))],
  }
  const { live, bought: purchases, preflight } = await adas({ ...two, saleMethods: [paidBy('9100', 'Cash', 400), paidBy('9101', 'Misc. (PayNow QR)', 420)] })
  assert.equal(live.length, 1)
  assert.deepEqual(purchases.map(p => [p!.source_sale_id, p!.total_sgd, p!.offline_method, p!.offline_method_label]), [
    ['9100 + 9101', '820.00', 'other', 'Misc. (PayNow QR) + Cash'],
  ])
  said(preflight, 'packages: 1 purchase(s) are of several Mindbody sales, which Mindbody shows as one holding: each names every sale number')

  // Both by one method are that method; and how one of them was paid is not how both were.
  const cash = await adas({ ...two, saleMethods: [paidBy('9100', 'Cash', 400), paidBy('9101', 'Cash', 420)] })
  assert.deepEqual(cash.bought.map(p => [p!.offline_method, p!.offline_method_label]), [['cash', 'Cash']])
  const half = await adas({ ...two, saleMethods: [paidBy('9100', 'Cash', 400)] })
  assert.deepEqual(half.bought.map(p => [p!.offline_method, p!.offline_method_label]), [[null, null]])
})

test('one sale of several packages is a Purchase for each, at its own price, paid the way the sale was', async () => {
  const { bought: purchases } = await adas({
    sales: [sale('9100', MARCH, 400), sale('9100', MARCH, 220, TEN)],
    optionSales: [bought(MARCH, 400), bought(MARCH, 220, TEN, many(10))],
    holdings: [holding(MARCH, 400), holding(MARCH, 220, TEN, many(10))],
    saleMethods: [paidBy('9100', 'Cash', 620)],
  })
  assert.deepEqual(purchases.map(p => [p!.source_sale_id, p!.total_sgd, p!.offline_method_label]).sort(), [
    ['9100', '220.00', 'Cash'],
    ['9100', '400.00', 'Cash'],
  ])
})

test('a Purchase is for what the package says was paid, where its sale says another figure, and is counted', async () => {
  const { live, bought: purchases, preflight } = await adas({ sales: [sale('9100', MARCH, 400)], optionSales: [bought(MARCH, 380)], holdings: [holding(MARCH, 380)] })
  assert.deepEqual([live[0]!.amount_paid_sgd, purchases[0]!.total_sgd, purchases[0]!.source_sale_id], ['380.00', '380.00', '9100'])
  assert.ok(preflight.schedule.some(n => /^packages: 1 purchase\(s\) are for what the package says was paid/.test(n)), preflight.schedule.join(' | '))
})

test('a plan s Purchase is the plan and its Add-On together, naming both sales, and is counted', async () => {
  const { archive, live, bought: purchases, preflight } = await adas({
    sales: [sale('9100', MARCH, 1500, PLAN), sale('9101', JUNE, 240, PASS)],
    optionSales: [bought(MARCH, 1500, PLAN, unlimited), bought(JUNE, 240, PASS, unlimited)],
    holdings: [holding(MARCH, 1500, PLAN, unlimited), holding(JUNE, 240, PASS, unlimited)],
    saleMethods: [paidBy('9100', 'Cash', 1500), paidBy('9101', 'Misc. (PayNow QR)', 240)],
  })
  assert.deepEqual(live.map(p => [p.amount_paid_sgd, p.cross_location_paid_sgd]), [['1500.00', '240.00']])
  assert.deepEqual(purchases.map(p => [p!.source_sale_id, p!.total_sgd, p!.offline_method_label]), [['9100 + 9101', '1740.00', 'Cash + Misc. (PayNow QR)']])
  assert.ok(!(archive.rows.purchases as Row[]).some(p => p.source_sale_id === '9101'), 'the pass is no Purchase of its own')
  // Hers, and Rick's at 120.00 in the fixture.
  const counted = preflight.schedule.filter(n => /with a purchase carry an Add-On/.test(n))
  assert.equal(counted.length, 1)
  assert.match(counted[0]!, /^packages: 2 plan\(s\) with a purchase carry an Add-On, 360\.00 in all/)
})

test('a method the table does not map refuses the build where only a live package was paid by it', async () => {
  const given = { sales: [sale('9100', MARCH, 400)], optionSales: [bought(MARCH, 400)], holdings: [holding(MARCH, 400)], saleMethods: [paidBy('9100', 'Misc. (Voucher)', 400)] }
  await assert.rejects(adas(given), (err: unknown) => {
    assert.ok(err instanceof ConfigError)
    assert.deepEqual(err.problems.map(p => p.match(/"([^"]+)"/)?.[1]), ['Misc. (Voucher)'])
    return true
  })
  await assert.doesNotReject(adas(given, { purchases: false }))
})
