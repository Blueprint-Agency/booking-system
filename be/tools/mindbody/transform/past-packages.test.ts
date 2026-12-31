import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { mapStudio, type MindbodyReports } from './mapper'
import type { AttendanceRow, OptionSaleRow, SaleRow } from './readers'
import { readReports } from './transform'

/**
 * A package that is over, as the member and staff read it: what was left when it
 * ended, which visits it paid for, and its Credit history. From the outside:
 * fixture reports and config in, archive rows out. Every member and figure here
 * is invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
/** A member with no sale, holding or visit of these options in the fixture. */
const ADA = '100000006'
const TEN = 'Class Pack -  Bundle of 10'

type Row = Record<string, any>
const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
const sold = (saleId: string, soldAt: SaleRow['soldAt'], total: number, description: string, quantity = 1): SaleRow => ({
  clientId: ADA,
  saleId,
  soldAt,
  description,
  location: 'Main Hall',
  quantity,
  total,
})
const registered = (option: string, from: OptionSaleRow['activation'], to: OptionSaleRow['expiration'], paid: number, left: number): OptionSaleRow => ({
  client: 'Reuse, Ada',
  phone: '',
  option,
  activation: from,
  expiration: to,
  paid,
  remaining: { unlimited: false, count: left },
})

/** The fixture with these added for Ada, who comes to the Hatha classes of the days given, each paid by the option beside it. */
async function adas(
  more: { sales?: SaleRow[]; optionSales?: OptionSaleRow[]; visits?: [d: number, month: number, option: string][] },
  edit: (c: Row) => void = () => {},
) {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Row
  config.history = { from: '2026-01-01', purchases: true }
  edit(config)
  const like = reports.attendance.find(a => a.status === 'Signed in' && /hatha/i.test(a.description))!
  const classLike = reports.schedule.find(s => /hatha/i.test(s.description))!
  const visits = more.visits ?? []
  const given: MindbodyReports = {
    ...reports,
    sales: [...reports.sales.filter(s => s.clientId !== ADA), ...(more.sales ?? [])],
    optionSales: [...reports.optionSales.filter(s => s.client !== 'Reuse, Ada'), ...(more.optionSales ?? [])],
    holdings: reports.holdings.filter(h => h.clientId !== ADA),
    schedule: [
      ...reports.schedule,
      ...visits.map(([d, month]) => ({ ...classLike, date: { year: 2026, month, day: d }, start: { hour: 6, minute: 0 }, end: { hour: 7, minute: 0 } })),
    ],
    attendance: [
      ...reports.attendance.filter(a => a.clientId !== ADA),
      ...visits.map(
        ([d, month, option]): AttendanceRow => ({ ...like, clientId: ADA, date: { year: 2026, month, day: d }, start: { hour: 6, minute: 0 }, end: { hour: 7, minute: 0 }, description: classLike.description, staff: classLike.staff, option }),
      ),
    ],
  }
  const { archive, ids, preflight } = mapStudio(given, validateConfig(config), TENANT)
  const me = ids.clients![ADA]
  const packages = (archive.rows.client_packages as Row[]).filter(p => p.client_id === me).sort((a, b) => String(a.expires_at).localeCompare(String(b.expires_at)))
  const seats = (archive.rows.bookings as Row[]).filter(b => b.client_id === me)
  const history = (id: string) =>
    (archive.rows.credit_movements as Row[])
      .filter(m => m.client_package_id === id)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  return { archive, preflight, packages, seats, history }
}

test('a pack that expired with credits left keeps them, and its history ends by saying they expired', async () => {
  const { packages, history, preflight } = await adas({
    sales: [sold('9001', day(2026, 3, 1), 200, TEN)],
    optionSales: [registered(TEN, day(2026, 3, 1), day(2026, 5, 1), 200, 8)],
    visits: [[2, 3, TEN], [9, 3, TEN]],
  })
  assert.deepEqual(packages.map(p => [p.active, p.credits_or_sessions_remaining, p.amount_paid_sgd]), [[false, 8, '200.00']])
  const rows = history(packages[0]!.id)
  assert.deepEqual(rows.map(m => [m.cause, m.delta, m.balance_after]), [['booked', -1, 9], ['booked', -1, 8], ['expired', 0, 8]])
  assert.equal(rows.at(-1)!.created_at, packages[0]!.expires_at)
  assert.ok(preflight.schedule.some(n => /1 past package\(s\) expired with 8 credit\(s\)/.test(n)))
})

test('two packs of one option running at once each take the visits Mindbody took off them', async () => {
  const { packages, seats, history } = await adas({
    sales: [sold('9001', day(2026, 3, 1), 200, TEN), sold('9002', day(2026, 3, 1), 200, TEN)],
    optionSales: [registered(TEN, day(2026, 3, 1), day(2026, 5, 1), 200, 9), registered(TEN, day(2026, 3, 1), day(2026, 6, 1), 200, 8)],
    visits: [[2, 3, TEN], [9, 3, TEN], [16, 3, TEN]],
  })
  assert.deepEqual(packages.map(p => [p.credits_or_sessions_remaining, seats.filter(b => b.client_package_id === p.id).length]), [[9, 1], [8, 2]])
  for (const p of packages) assert.ok(!history(p.id).some(m => m.cause === 'opening'), 'each accounts for itself')
})

test('a pack renewed before it ended takes only its own visits, and the rest are on the one still held', async () => {
  const { packages, seats, history } = await adas({
    sales: [sold('9001', day(2026, 3, 1), 200, TEN), sold('9002', day(2026, 4, 1), 200, TEN)],
    // The first has 8 left as Mindbody has it, so 2 came off it; the second is held, 3 used.
    optionSales: [registered(TEN, day(2026, 3, 1), day(2026, 6, 30), 200, 8), registered(TEN, day(2026, 4, 1), day(2090, 7, 1), 200, 7)],
    visits: [[2, 3, TEN], [9, 3, TEN], [5, 4, TEN], [8, 4, TEN], [12, 4, TEN]],
  })
  assert.deepEqual(packages.map(p => [p.active, p.credits_or_sessions_remaining, seats.filter(b => b.client_package_id === p.id).length]), [[false, 8, 2], [true, 7, 3]])
  for (const p of packages) assert.ok(!history(p.id).some(m => m.cause === 'opening'), 'each accounts for itself')
})

test('a free pass given back is on no member, and the visit is on the one that was used', async () => {
  const { packages, seats, preflight } = await adas({
    sales: [
      sold('9001', day(2026, 3, 2), 0, 'ClassPass'),
      sold('9002', day(2026, 3, 9), 0, 'ClassPass'),
      // Given back after both were sold: the register says which, by listing the other.
      sold('9003', day(2026, 3, 10), -0, 'ClassPass', -1),
    ],
    optionSales: [registered('ClassPass', day(2026, 3, 9), day(2026, 3, 9), 0, 0)],
    visits: [[9, 3, 'ClassPass']],
  })
  assert.deepEqual(packages.map(p => [String(p.purchased_at).slice(0, 10), p.credits_or_sessions_remaining]), [['2026-03-08', 0]])
  assert.deepEqual(seats.map(b => b.client_package_id), [packages[0]!.id])
  assert.ok(preflight.schedule.some(n => /1 free pass\(es\) were given back unused/.test(n)))
})

test('a visit Mindbody charged to an access pass is on the plan the pass ran beside, and spends nothing', async () => {
  const plan = { ...registered('Unlimited 12', day(2026, 2, 1), day(2026, 8, 1), 900, 0), remaining: { unlimited: true, count: 0 } as OptionSaleRow['remaining'] }
  const { packages, seats } = await adas({
    sales: [sold('9001', day(2026, 2, 1), 900, 'Unlimited 12')],
    optionSales: [plan],
    visits: [[2, 3, 'Riverside Studio Access'], [7, 9, 'Riverside Studio Access']],
  })
  assert.equal(packages.length, 1)
  const on = (d: string) => seats.find(b => String(b.booked_at).startsWith(d))!
  assert.deepEqual([on('2026-03-01').client_package_id, on('2026-03-01').credits_or_sessions_used], [packages[0]!.id, 0])
  assert.equal(on('2026-09-06').client_package_id, null, 'no plan ran that day')
})

test('a plan renewed before the one running ends has no visit until it starts', async () => {
  const plan = (from: OptionSaleRow['activation'], to: OptionSaleRow['expiration']) => ({
    ...registered('Unlimited 12', from, to, 900, 0),
    remaining: { unlimited: true, count: 0 } as OptionSaleRow['remaining'],
  })
  const { packages, seats } = await adas({
    sales: [sold('9001', day(2026, 2, 1), 900, 'Unlimited 12'), sold('9002', day(2026, 3, 1), 900, 'Unlimited 12')],
    optionSales: [plan(day(2026, 2, 1), day(2089, 1, 31)), plan(day(2089, 2, 1), day(2090, 1, 31))],
    visits: [[2, 2, 'Unlimited 12'], [9, 3, 'Unlimited 12'], [16, 3, 'Riverside Studio Access']],
  })
  const running = packages.find(p => p.expires_at !== null)!
  const waiting = packages.find(p => p.expires_at === null)!
  assert.ok(running && waiting)
  assert.deepEqual(seats.map(b => b.client_package_id), [running.id, running.id, running.id])
})

test('a purchase the register has and no sales report does is named, with its money', async () => {
  const { packages, preflight } = await adas({ optionSales: [registered(TEN, day(2026, 3, 1), day(2026, 5, 1), 200, 8)] })
  assert.equal(packages.length, 0)
  assert.ok(preflight.schedule.some(n => /Reuse, Ada — ".*Bundle of 10", 200\.00, 2026-03-01 to 2026-05-01, is in Pricing Option Expirations with no sale/.test(n)))
})

test('a weekly class with nothing to come is a series staff can reach: its last class, where history brought it', async () => {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Row
  config.history = { from: '2026-01-01', purchases: false }
  const asOf = '2026-09-17'
  const upTo = (r: { date: { year: number; month: number; day: number } }) =>
    `${r.date.year}-${String(r.date.month).padStart(2, '0')}-${String(r.date.day).padStart(2, '0')}` < asOf
  const { archive } = mapStudio({ ...reports, schedule: reports.schedule.filter(upTo), roster: reports.roster.filter(upTo) }, validateConfig(config), TENANT)
  const [series] = archive.rows.class_series as Row[]
  const linked = (archive.rows.classes as Row[]).filter(c => c.series_id === series!.id)
  assert.equal(linked.length, 1, 'its last, and no earlier one')
  assert.equal(new Date(new Date(linked[0]!.starts_at).getTime() + 8 * 3_600_000).toISOString().slice(0, 10), series!.last_date)
})

test('a recent late cancel is the member s own where the studio has no cancellation cap, and spares the cap where it has one', async () => {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  const like = reports.attendance.find(a => a.status === 'Signed in' && a.date.month === 9)!
  for (const [cancelCapEnabled, source] of [[false, 'client'], [true, 'admin']] as const) {
    const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Row
    config.history = { from: '2026-01-01', purchases: false }
    config.policy.cancelCapEnabled = cancelCapEnabled
    const { archive } = mapStudio(
      { ...reports, cancellations: [], roster: reports.roster.filter(r => r.clientId !== like.clientId), attendance: [{ ...like, status: 'Late Cancel' }] },
      validateConfig(config),
      TENANT,
    )
    assert.deepEqual((archive.rows.cancellations as Row[]).map(c => c.source), [source])
  }
})
