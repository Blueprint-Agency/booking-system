import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { mapStudio } from './mapper'
import { readItemPrices, readSaleClients,readSaleMethods } from './readers'
import { readReports } from './transform'
import { readXlsxTable } from './xlsx'

/**
 * 44 Sales (Detail, Accrual): how each Mindbody sale was paid. The fixture is an
 * invented workbook shaped like the real export (`fixtures/sale-methods.rows.json`,
 * built by `fixtures/build-workbook.ts`): one row per item line × payment, so a
 * sale paid two ways repeats its line with each part in "Total Paid w/ Payment Method".
 */

const FIXTURES = path.join(__dirname, 'fixtures', 'reports')
const WORKBOOK = path.join(FIXTURES, 'Sales', '44 Sales', '44 Sales - Detail Accrual.xlsx')

const read = async () => readSaleMethods(await readXlsxTable(readFileSync(WORKBOOK)))

test('sale methods: a sale paid one way is one row, its lines added up', async () => {
  const rows = await read()
  assert.deepEqual(rows.filter(r => r.saleId === '15001'), [{ saleId: '15001', methodLabel: 'Cash', amount: 120 }])
  // Two items on one card: still one sale paid one way.
  assert.deepEqual(rows.filter(r => r.saleId === '15002'), [{ saleId: '15002', methodLabel: 'Credit card (Test Card-Keyed)', amount: 120 }])
})

test('sale methods: a sale split across two methods is a row per method, each with its own part', async () => {
  const rows = await read()
  assert.deepEqual(rows.filter(r => r.saleId === '25003'), [
    { saleId: '25003', methodLabel: 'Cash', amount: 50 },
    { saleId: '25003', methodLabel: 'Credit card (Test Card-Keyed)', amount: 150 },
  ])
  // Two payments by the same method are that method once, for both parts.
  assert.deepEqual(rows.filter(r => r.saleId === '25004'), [{ saleId: '25004', methodLabel: 'Misc. (Test Wallet)', amount: 80.5 }])
})

test('sale methods: a refund line is its sale with the money going back', async () => {
  const rows = await read()
  assert.deepEqual(rows.filter(r => r.saleId === '35005'), [{ saleId: '35005', methodLabel: 'Cash', amount: -120 }])
  // A return that moved no money has no method, and nothing to record.
  assert.deepEqual(rows.filter(r => r.saleId === '35006'), [])
  // A $0 sale keeps the method Mindbody gave it; the transform decides what a comp is.
  assert.deepEqual(rows.filter(r => r.saleId === '35007'), [{ saleId: '35007', methodLabel: 'Misc. (Test Comp)', amount: 0 }])
})

test('sale methods: header, group, blank and total rows are skipped', async () => {
  const rows = await read()
  assert.deepEqual(rows.map(r => r.saleId), ['15001', '15002', '25003', '25003', '25004', '35005', '35007'])
})

test('sale methods: a paid line with no method is refused, not read as some method', () => {
  const header = ['Sale Date', 'Client ID', 'Sale ID', 'Item Total', 'Total Paid w/ Payment Method', 'Payment Method']
  const table = [header, ['69459', '100000001', '15001', '60', '60', '']].map(cells => ({ cells, links: cells.map(() => null) }))
  assert.throws(() => readSaleMethods(table), /15001.*no payment method/)
})

test('sale methods: a workbook that is not the Sales report is refused by name', () => {
  const table = [['Client', 'Total']].map(cells => ({ cells, links: cells.map(() => null) }))
  assert.throws(() => readSaleMethods(table), /Sales \(detail\).*Payment Method/)
})

test('item prices: what one of each item cost, however many payments it was paid by', async () => {
  const prices = readItemPrices(await readXlsxTable(readFileSync(WORKBOOK)))
  assert.equal(prices['25003/unlimited 3'], 200, 'paid 50 and 150')
  assert.equal(prices['15001/class pack - bundle of 5'], 120)
  // One option at two prices in one sale: neither is the price of one.
  const rows = [['Sale ID', 'Item name', 'Item Total', 'Total Paid w/ Payment Method'], ['7', 'Pack', '5', '5'], ['7', 'Pack', '6', '6']]
  assert.deepEqual(readItemPrices(rows.map(cells => ({ cells, links: cells.map(() => null) }))), {})
})

test('sale clients: each sale number with the one client the report names; a sale it names two for is left out', async () => {
  assert.deepEqual(readSaleClients(await readXlsxTable(readFileSync(WORKBOOK))), {
    15001: '100000001',
    15002: '100000002',
    25003: '100000003',
    25004: '100000004',
    35005: '100000001',
    35006: '100000002',
    35007: '100000005',
  })
  const rows = [['Sale ID', 'Client ID', 'Total Paid w/ Payment Method', 'Payment Method'], ['7', '100000001', '5', 'Cash'], ['7', '100000002', '5', 'Cash']]
  assert.deepEqual(readSaleClients(rows.map(cells => ({ cells, links: cells.map(() => null) }))), {})
})

test('a sale linked to a client id no member has is the member s whom the Sales report names for that sale number', async () => {
  const reports = await readReports(FIXTURES)
  // Kim's July pack, under an id Mindbody has since replaced.
  const sales = reports.sales.map(s => (s.saleId === '7700' ? { ...s, clientId: '100000077' } : s))
  const config = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: true }
  const kims = (saleClients: Record<string, string> | null) => {
    const { archive, ids, preflight } = mapStudio({ ...reports, sales, saleClients }, validateConfig(config), '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a')
    return { bought: archive.rows.client_packages!.filter(p => p.client_id === ids.clients!['100000005']).map(p => p.amount_paid_sgd), notes: preflight.schedule }
  }
  assert.deepEqual(kims(null).bought, [])
  const found = kims({ 7700: '100000005', 7500: '100000005' })
  assert.deepEqual(found.bought, ['250.00'], 'only hers: a sale whose own client is a member stays with them')
  assert.ok(found.notes.includes('sales: 1 sale line(s) under client 100000077, whom no member is, are on 100000005 Kim Lee, whom the Sales report names for them'), found.notes.join(' | '))
})

test('sale methods: a download folder holding the report reads it', async () => {
  const reports = await readReports(FIXTURES)
  assert.deepEqual(reports.saleMethods, await read())
})
