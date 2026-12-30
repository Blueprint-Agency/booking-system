import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { figuresOf } from './figures'
import { mapStudio } from './mapper'
import type { HoldingRow, OptionSaleRow, SaleRow } from './readers'
import { readReports } from './transform'

/**
 * A pass for the other Location is the Add-On of the plan it was bought to go
 * with: the one running while the pass does. Every pass paid for is on a plan or
 * is named. The members and figures are invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const ADA = '100000006'
const PLAN = 'Unlimited 12'
const PASS = 'Riverside Studio Access'
const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
type Day = ReturnType<typeof day>
const unlimited = { unlimited: true as const }

const bought = (option: string, activation: Day, expiration: Day, paid: number): OptionSaleRow => ({
  client: 'Reuse, Ada',
  phone: '',
  option,
  activation,
  expiration,
  paid,
  remaining: unlimited,
})
/** Visits Remaining's one row for a member's purchases of an option: the first start, the last end, the money of what is still running. */
const holding = (option: string, firstActivation: Day, lastExpiration: Day, totalPaid: number): HoldingRow => ({
  clientId: ADA,
  serviceCategory: 'Main Hall',
  option,
  firstActivation,
  lastExpiration,
  totalPaid,
  purchased: unlimited,
  remaining: unlimited,
  unbooked: unlimited,
})
const sale = (saleId: string, soldAt: Day, total: number, description: string): SaleRow => ({ clientId: ADA, saleId, soldAt, description, location: 'Main Hall', quantity: 1, total })

async function adas(more: { plans: OptionSaleRow[]; passes: OptionSaleRow[]; sales?: SaleRow[]; home?: string }) {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-01-01', purchases: true }
  const together = (rows: OptionSaleRow[]) =>
    rows.length === 0 ? [] : [holding(rows[0]!.option, rows[0]!.activation, rows.at(-1)!.expiration, rows.reduce((sum, r) => sum + r.paid, 0))]
  const mapped = mapStudio(
    {
      ...reports,
      retention: [...reports.retention, { ...reports.retention[0]!, id: ADA, location: more.home ?? '1' }],
      optionSales: [...reports.optionSales, ...more.plans, ...more.passes],
      holdings: [...reports.holdings, ...together(more.plans), ...together(more.passes)],
      sales: [...reports.sales, ...(more.sales ?? [])],
      salesByMonth: null,
    },
    validateConfig(config),
    TENANT,
  )
  const plans = mapped.archive.rows.client_packages!.filter(p => p.client_id === mapped.ids.clients![ADA] && p.kind === 'unlimited' && p.active)
  return {
    ...mapped,
    /** Each plan's price and Add-On, the sooner-ending first. */
    plans: plans.map(p => [p.amount_paid_sgd, p.cross_location_paid_sgd]).sort(),
    left: mapped.preflight.notMigrated.filter(n => n.clientId === ADA && n.option === PASS),
  }
}

const first = bought(PLAN, day(2026, 2, 1), day(2026, 12, 31), 1500)
const renewal = bought(PLAN, day(2027, 1, 1), day(2027, 12, 31), 1600)

test('a pass bought to go with the renewal is on the renewal, not on the plan ending first', async () => {
  const { plans, left } = await adas({ plans: [first, renewal], passes: [bought(PASS, day(2027, 1, 10), day(2027, 12, 31), 360)] })
  assert.deepEqual(plans, [['1500.00', null], ['1600.00', '360.00']])
  assert.deepEqual(left, [])
})

test('a pass for each plan is on each, at what each cost', async () => {
  const { plans, archive, ids, preflight } = await adas({
    plans: [first, renewal],
    passes: [bought(PASS, day(2026, 3, 1), day(2027, 1, 5), 240), bought(PASS, day(2027, 1, 1), day(2027, 12, 31), 360)],
    sales: [sale('9100', day(2026, 1, 30), 1500, PLAN), sale('9101', day(2026, 1, 30), 240, PASS), sale('9102', day(2026, 8, 2), 1600, PLAN), sale('9103', day(2026, 8, 2), 360, PASS)],
  })
  assert.deepEqual(plans, [['1500.00', '240.00'], ['1600.00', '360.00']])
  // Its sale is on the plan with it, so the month's money reconciles with nothing left out.
  const months = preflight.sales.months
  assert.deepEqual([months['2026-01']!.leftOut, months['2026-01']!.finance], [0, 174000])
  assert.deepEqual(preflight.sales.problems, [])
  assert.ok(archive.rows.client_packages!.some(p => p.client_id === ids.clients![ADA]))
})

test('several passes over one plan are one Add-On for all they cost', async () => {
  const { plans } = await adas({ plans: [first], passes: [bought(PASS, day(2026, 8, 1), day(2026, 9, 30), 20), bought(PASS, day(2026, 10, 1), day(2026, 11, 30), 20)] })
  assert.deepEqual(plans, [['1500.00', '40.00']])
})

test('a pass that runs while no plan does is named with its money', async () => {
  const { plans, left } = await adas({ plans: [first], passes: [bought(PASS, day(2027, 6, 1), day(2027, 12, 31), 90)] })
  assert.deepEqual(plans, [['1500.00', null]])
  assert.deepEqual(left.map(n => [n.expires, n.reason]), [['2027-12-31', 'a pass for 90.00 from 2027-06-01, and no Unlimited Plan at the other Location runs while it does']])
})

test('a pass paid for at the Location the plan is already homed at is left to the studio, not guessed', async () => {
  const { plans, preflight } = await adas({ plans: [first], passes: [bought(PASS, day(2026, 8, 1), day(2026, 12, 31), 360)], home: '2' })
  assert.deepEqual(plans, [['1500.00', null]])
  assert.ok(
    preflight.schedule.includes(
      `packages: ${ADA} Ada Reuse: paid 360.00 for "${PASS}" (2026-08-01 to 2026-12-31), and their plan is already at that Location, so it opens nothing: ask the studio which Location was meant`,
    ),
    preflight.schedule.join(' | '),
  )
})

test('an Add-On paid for on a free plan is money: Finance counts it, and so do the figures', async () => {
  const { archive, preflight, plans } = await adas({
    plans: [{ ...first, paid: 0 }],
    passes: [bought(PASS, day(2026, 3, 1), day(2026, 12, 31), 120)],
    sales: [sale('9100', day(2026, 2, 1), 0, PLAN), sale('9101', day(2026, 5, 7), 120, PASS)],
  })
  assert.deepEqual(plans, [['0.00', '120.00']])
  const before = figuresOf((await adas({ plans: [], passes: [] })).archive).revenueByMonth['2026-02'] ?? 0
  assert.equal(figuresOf(archive).revenueByMonth['2026-02']! - before, 12000)
  assert.deepEqual(preflight.sales.problems, [])
})
