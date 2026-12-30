import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { packArchive } from '../../../src/services/tenants/transfer-archive'
import { validateConfig } from './config'
import { figuresOf } from './figures'
import { mapStudio, renderPreflight, type MindbodyReports } from './mapper'
import type { HoldingRow, OptionSaleRow, SaleRow } from './readers'
import { readReports, transformMindbody, verifyImport } from './transform'

/**
 * When each package was sold, which is the month Finance files its money in. A
 * live package is dated on the sale it came from, never on the day it starts or
 * the minute the reports were downloaded, and its sale is never history as
 * well. From the outside: fixture reports and config in, archive rows,
 * preflight and figures out. Every member and figure here is invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const REPORTS = path.join(FIXTURES, 'reports')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const JANE = '100000001'
/** A member with no sale of the pack, and no return of one, in the fixture. */
const ADA = '100000006'
/** The fixture's download: 02:00 on 17 September 2026 in Singapore. */
const DOWNLOAD = '2026-09-16T18:00:00.000Z'
const TWENTY = 'Class Pack - Bundle of 20'

const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
/** Midnight on a day at the studio, as an instant. */
const at = (year: number, month: number, d: number) => new Date(Date.UTC(year, month - 1, d) - 8 * 3_600_000).toISOString()

const config = (purchases = true) => {
  const c = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  c.history = { from: '2026-01-01', purchases }
  return c
}

const sale = (saleId: string, soldAt: SaleRow['soldAt'], total: number, description = TWENTY): SaleRow => ({
  clientId: ADA,
  saleId,
  soldAt,
  description,
  location: 'Main Hall',
  quantity: 1,
  total,
})
const bought = (activation: OptionSaleRow['activation'], paid: number, over: Partial<OptionSaleRow> = {}): OptionSaleRow => ({
  client: 'Reuse, Ada',
  phone: '',
  option: TWENTY,
  activation,
  expiration: day(2090, 6, 1),
  paid,
  remaining: { unlimited: false, count: 20 },
  ...over,
})
const holding = (firstActivation: HoldingRow['firstActivation'], totalPaid: number, left = 20): HoldingRow => ({
  clientId: ADA,
  serviceCategory: 'Class Bundles',
  option: TWENTY,
  firstActivation,
  lastExpiration: day(2090, 6, 1),
  totalPaid,
  purchased: { unlimited: false, count: left },
  remaining: { unlimited: false, count: left },
  unbooked: { unlimited: false, count: left },
})

/** The fixture, with Ada holding a Bundle of 20 bought as each test says. */
type More = Pick<MindbodyReports, 'sales' | 'optionSales' | 'holdings'> & Partial<Pick<MindbodyReports, 'members' | 'roster'>>
async function adas(more: More, edit: (c: Record<string, any>) => void = () => {}) {
  const reports = await readReports(REPORTS)
  const c = config()
  edit(c)
  const withAda: MindbodyReports = {
    ...reports,
    sales: [...reports.sales, ...more.sales],
    optionSales: [...reports.optionSales, ...more.optionSales],
    holdings: [...reports.holdings, ...more.holdings],
    members: [...reports.members, ...(more.members ?? [])],
    roster: [...reports.roster, ...(more.roster ?? [])],
    // The fixture's Sales workbook is other sales; Big Spenders stands in for it.
    salesByMonth: null,
  }
  const mapped = mapStudio(withAda, validateConfig(c), TENANT)
  const ada = mapped.archive.rows.client_packages!.filter(p => p.client_id === mapped.ids.clients![ADA] && p.source_class_package_id === mapped.ids.class_packages![TWENTY])
  const expected = { ...figuresOf(mapped.archive), salesByMonth: mapped.preflight.sales.months }
  return { ...mapped, ada, live: ada.filter(p => p.active), expected }
}

test('FIN-108 a renewal paid for ahead is dated on the day it was sold, and waits with the same clock', async () => {
  const { live, ada, expected, preflight } = await adas({
    sales: [sale('9100', day(2026, 3, 5), 400)],
    optionSales: [bought(day(2026, 12, 1), 400)],
    holdings: [holding(day(2026, 12, 1), 400)],
  })
  assert.equal(ada.length, 1, 'its sale is not history as well')
  assert.equal(live[0]!.purchased_at, at(2026, 3, 5))
  assert.deepEqual([live[0]!.expires_at, live[0]!.validity_days, live[0]!.credits_or_sessions_remaining], [null, 120, 20], 'Dormant, its whole validity to come')
  // A live package has no Purchase, whatever its sale says.
  assert.equal(live[0]!.purchase_id, null)
  assert.equal(expected.revenueByMonth['2026-03'], 40000)
  assert.deepEqual(preflight.sales.problems, [])
})

test('a running package sold before it started is dated on its sale and still ends when Mindbody says', async () => {
  const { live, ada } = await adas({
    sales: [sale('9100', day(2026, 5, 30), 400)],
    optionSales: [bought(day(2026, 8, 2), 400)],
    holdings: [holding(day(2026, 8, 2), 400)],
  })
  assert.equal(ada.length, 1)
  assert.deepEqual([live[0]!.purchased_at, live[0]!.expires_at], [at(2026, 5, 30), '2090-06-01T15:59:59.000Z'])
})

test('a holding split into its purchases dates each on its own sale', async () => {
  const { live } = await adas({
    sales: [sale('9100', day(2026, 2, 10), 400), sale('9101', day(2026, 6, 11), 420)],
    optionSales: [bought(day(2026, 3, 1), 400, { expiration: day(2089, 1, 1) }), bought(day(2026, 8, 1), 420)],
    holdings: [holding(day(2026, 3, 1), 820, 40)],
  })
  assert.deepEqual(
    live.map(p => `${p.amount_paid_sgd} ${p.purchased_at} ${p.expires_at}`).sort(),
    [`400.00 ${at(2026, 2, 10)} 2089-01-01T15:59:59.000Z`, `420.00 ${at(2026, 6, 11)} 2090-06-01T15:59:59.000Z`],
  )
})

test('a sale paid two ways is one live package, and no part of it is history as well', async () => {
  const { archive, live, ada, expected } = await adas({
    // Big Spenders has a line per payment; the register has the one purchase.
    sales: [sale('9100', day(2026, 4, 3), 300), sale('9100', day(2026, 4, 3), 100)],
    optionSales: [bought(day(2026, 4, 20), 400)],
    holdings: [holding(day(2026, 4, 20), 400)],
  })
  assert.equal(ada.length, 1)
  assert.deepEqual([live[0]!.amount_paid_sgd, live[0]!.purchased_at], ['400.00', at(2026, 4, 3)])
  assert.equal(archive.rows.purchases!.filter(p => p.source_sale_id === '9100').length, 0)
  assert.equal(expected.revenueByMonth['2026-04'], 40000, 'counted once')
})

test('a package whose start was put back to before its sale is that sale, not a second one', async () => {
  const { live, ada, expected } = await adas({
    sales: [sale('9100', day(2026, 5, 14), 400)],
    optionSales: [bought(day(2026, 4, 30), 400)],
    holdings: [holding(day(2026, 4, 30), 400)],
  })
  assert.equal(ada.length, 1)
  assert.equal(live[0]!.purchased_at, at(2026, 5, 14))
  assert.equal(expected.revenueByMonth['2026-04'], undefined)
  assert.equal(expected.revenueByMonth['2026-05'], 40000)
})

test('with no sale to be found, a started package is dated on its start and one not started on the download, and each is named', async () => {
  const started = await adas({ sales: [], optionSales: [bought(day(2026, 8, 2), 400)], holdings: [holding(day(2026, 8, 2), 400)] })
  assert.equal(started.live[0]!.purchased_at, at(2026, 8, 2))
  assert.ok(
    started.preflight.schedule.includes(`packages: no sale found, dated on its start — ${ADA} Ada Reuse: ${TWENTY}, 400.00, started 2026-08-02`),
    started.preflight.schedule.join(' | '),
  )
  assert.equal(started.expected.salesByMonth['2026-08']!.noSale, 40000)

  const waiting = await adas({ sales: [], optionSales: [bought(day(2026, 12, 1), 400)], holdings: [holding(day(2026, 12, 1), 400)] })
  assert.equal(waiting.live[0]!.purchased_at, DOWNLOAD)
  assert.ok(
    waiting.preflight.schedule.includes(`packages: no sale found, dated on the download — ${ADA} Ada Reuse: ${TWENTY}, 400.00, starts 2026-12-01`),
    waiting.preflight.schedule.join(' | '),
  )
  assert.ok(waiting.preflight.schedule.some(n => /^packages: 1 package\(s\) have no sale in Big Spenders and had not started, so Finance shows each on the download day \(2026-09-17\)/.test(n)))
})

test('a sale still live in Mindbody that no package took is named with its member and its money', async () => {
  // Two members of one name, neither with a phone, and a sale at another price
  // than the register's: whose purchase it is is not certain, so nobody is given it.
  const twin = { id: '100000019', firstName: 'Ada', lastName: 'Reuse', email: 'ada.two@example.test', phone: '', mobile: '', country: '' }
  const { ada, preflight, expected } = await adas({
    sales: [sale('9100', day(2026, 8, 5), 400)],
    optionSales: [bought(day(2026, 12, 1), 380)],
    holdings: [],
    members: [twin],
  })
  assert.equal(ada.length, 0)
  assert.ok(
    preflight.schedule.some(n => n.startsWith(`history purchases: Ada Reuse (${ADA}) — "${TWENTY}" sold 2026-08-05 for 400.00 is still live in the register (2026-12-01 to 2090-06-01)`)),
    preflight.schedule.join(' | '),
  )
  const without = await adas({ sales: [], optionSales: [], holdings: [] })
  assert.equal(expected.salesByMonth['2026-08']!.leftOut - (without.expected.salesByMonth['2026-08']?.leftOut ?? 0), 40000)
})

test('a renewal is a live package though the report still shows the used-up one before it', async () => {
  const { live, expected } = await adas({
    sales: [sale('9100', day(2026, 8, 5), 400)],
    optionSales: [bought(day(2026, 12, 1), 400)],
    holdings: [{ ...holding(day(2025, 1, 1), 400, 0), lastExpiration: day(2026, 1, 1) }],
  })
  assert.equal(live.length, 1)
  assert.deepEqual(
    [live[0]!.credits_or_sessions_remaining, live[0]!.expires_at, live[0]!.amount_paid_sgd, live[0]!.purchased_at],
    [20, null, '400.00', at(2026, 8, 5)],
  )
  assert.equal(expected.salesByMonth['2026-08']!.noSale, 0)
})

test('a live plan the report leaves out goes to the member its sale names, where two members share a name and a phone', async () => {
  const twin = { id: '100000019', firstName: 'Ada', lastName: 'Reuse', email: 'ada.two@example.test', phone: '', mobile: '', country: '' }
  const reports = await readReports(REPORTS)
  const seat = { ...reports.roster.find(r => r.date.year === 2090 && r.clientId === JANE)!, clientId: ADA, status: 'Reserved' }
  const { live, archive, ids } = await adas({
    sales: [sale('9100', day(2026, 8, 5), 400)],
    optionSales: [bought(day(2026, 9, 1), 400)],
    holdings: [],
    members: [twin],
    roster: [seat],
  })
  assert.equal(live.length, 1, 'on the member whose id is on the sale')
  assert.equal(archive.rows.client_packages!.filter(p => p.client_id === ids.clients!['100000019']).length, 0)
  // After her other live package, the ClassPass visit, has run out.
  const toCome = archive.rows.classes!.find(c => c.starts_at === '2090-01-02T11:00:00.000Z')!.id
  const booked = archive.rows.bookings!.find(b => b.client_id === ids.clients![ADA] && b.class_id === toCome)!
  assert.equal(booked.client_package_id, live[0]!.id, 'and it pays for the class she is booked on')
  assert.equal(live[0]!.credits_or_sessions_remaining, 19)
})

test('FIN-109 verify: a package filed on the download day is caught by the Sales report, though the studio matches its archive', async () => {
  const { archive, live, expected } = await adas({
    sales: [sale('9100', day(2026, 3, 5), 400)],
    optionSales: [bought(day(2026, 12, 1), 400)],
    holdings: [holding(day(2026, 12, 1), 400)],
  })
  assert.deepEqual(await verifyImport(expected, await packArchive(archive)), [])

  // The archive as it was once written: everything counted off it agrees with it.
  live[0]!.purchased_at = DOWNLOAD
  const wrong = { ...figuresOf(archive), salesByMonth: expected.salesByMonth }
  const differences = await verifyImport(wrong, await packArchive(archive))
  assert.equal(differences.length, 2, differences.join(' | '))
  assert.match(differences[0]!, /^2026-03: Finance shows 0\.00 sold, and the Sales report makes it 400\.00 \(400\.00 sold, /)
  // September already has the fixture's 970.00 no sale is found for: two workshop places and a trial.
  assert.match(differences[1]!, /^2026-09: Finance shows 1370\.00 sold, and the Sales report makes it 970\.00 /)

  // A file written before the comparison existed is compared without it.
  const { salesByMonth: _, ...older } = wrong
  assert.deepEqual(await verifyImport(older, await packArchive(archive)), [])
})

test('Finance is held against the Sales report month by month, and what is left out is counted', async () => {
  const reports = await readReports(REPORTS)
  // The workbook s own months: payments added up, returns apart.
  assert.deepEqual(reports.salesByMonth, { '2090-03': { sold: 120 + 120 + 200 + 80.5, returned: -120 } })

  const { preflight, expected } = await adas({ sales: [], optionSales: [], holdings: [] })
  // July: three class packs, the PT pack and a towel, which is on no package.
  const july = expected.salesByMonth['2026-07']!
  assert.deepEqual([july.report, july.leftOut, july.finance], [3 * 25000 + 120000 + 1500, 1500, expected.revenueByMonth['2026-07']])
  for (const [month, m] of Object.entries(expected.salesByMonth)) {
    assert.equal(m.finance, m.report - m.leftOut + m.noSale + m.other, month)
    assert.equal(m.finance, expected.revenueByMonth[month] ?? 0, month)
  }
  assert.ok(renderPreflight(preflight).includes('| 2026-07 | 1965.00 | -15.00 | 0.00 | 0.00 | 1950.00 |'))

  // The transform writes the same comparison into the expected figures.
  const whole = await transformMindbody({ reportsDir: REPORTS, config: config(), tenantId: TENANT })
  assert.equal(whole.expected.salesByMonth!['2090-03']!.leftOut, 52050)
})

test('a length no purchase in Mindbody ever ran is named in the preflight', async () => {
  const none = { sales: [], optionSales: [], holdings: [] }
  const single = { name: 'Single Visit', mindbodyNames: ['Single Visit'], migrate: 'sell', kind: 'credit_bundle', credits: 1, validityDays: 30, priceSgd: 25 }
  const visit = (runs: number): OptionSaleRow => bought(day(2026, 6, 1), 25, { option: 'Single Visit', expiration: day(2026, 6, runs), remaining: { unlimited: false, count: 0 } })
  const line = async (optionSales: OptionSaleRow[]) =>
    (await adas({ ...none, optionSales }, c => c.catalogue.push(single))).preflight.schedule.filter(n => n.startsWith('catalogue: "Single Visit"') && /good for/.test(n))

  assert.deepEqual(await line([visit(7), visit(7), visit(2)]), [
    'catalogue: "Single Visit" (on sale) is good for 30 day(s) here, and Mindbody most often gave it 7 (2 of 3 sold): that figure is a default or typed by hand — confirm it with the studio',
  ])
  assert.match((await line([]))[0]!, /and no report shows how long Mindbody gave it: that figure is a default/)
  assert.deepEqual(await line([visit(7), visit(30)]), [])
})

test('Jane s live packs keep their dates, being sold on the day they started', async () => {
  const { archive, ids } = await adas({ sales: [], optionSales: [], holdings: [] })
  const jane = archive.rows.client_packages!.filter(p => p.client_id === ids.clients![JANE] && p.active)
  assert.deepEqual(jane.map(p => p.purchased_at).sort(), [at(2026, 8, 1), at(2026, 8, 20)])
})
