import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { proposeCatalogue } from './catalogue'
import { starterConfig, validateConfig } from './config'
import { reportFacts, staffFacts } from './facts'
import { fillConfigs, type StudioAnswers } from './fill'
import { mapStudio, type MindbodyReports } from './mapper'
import type { AttendanceRow, HoldingRow, SaleRow } from './readers'
import { readReports } from './transform'
import { dateOfIso } from './values'

/**
 * Pricing options the studio stopped selling, which Mindbody drops from the
 * register (Pricing Option Expirations) but not from Visits Remaining or the
 * sales. Each is an archived package, so what was paid for it and the visits it
 * paid for come across. Every option and figure here is invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const REPORTS = path.join(FIXTURES, 'reports')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const RICK = '100000002'
const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
const asOf = dateOfIso('2026-09-17')

const held = (option: string, over: Partial<HoldingRow> = {}): HoldingRow => ({
  clientId: RICK,
  serviceCategory: 'Opening Offers',
  option,
  firstActivation: day(2026, 6, 10),
  lastExpiration: day(2026, 9, 7),
  totalPaid: 0,
  purchased: { unlimited: true },
  remaining: { unlimited: true },
  unbooked: { unlimited: true },
  ...over,
})
const sold = (saleId: string, description: string, total: number, soldAt = day(2026, 6, 1)): SaleRow => ({
  clientId: RICK,
  saleId,
  soldAt,
  description,
  location: 'Main Hall',
  quantity: 1,
  total,
})
const count = (n: number) => ({ unlimited: false as const, count: n })

/** The fixture's reports, with options no register row names. */
async function retired(): Promise<MindbodyReports> {
  const reports = await readReports(REPORTS)
  return {
    ...reports,
    holdings: [
      ...reports.holdings,
      held('Opening Offer - Unlimited 3'),
      held('Opening Offer - Bundle of 4', { purchased: count(4), remaining: count(0), unbooked: count(0) }),
      held('Handstand Workshop - Old Rate', { serviceCategory: 'Handstand Workshop', purchased: count(1), remaining: count(0) }),
      held('Hill Retreat - Twin', { serviceCategory: 'Hill Retreat', purchased: count(1), remaining: count(0) }),
    ],
    sales: [
      ...reports.sales,
      sold('9201', 'Opening Offer - Unlimited 3', 300),
      sold('9202', 'Opening Offer - Bundle of 4', 80),
      // In no other report: one that reads as a package, and one that could be anything on the shelf.
      sold('9203', 'Early Class Pack - Bundle of 30', 600),
      sold('9204', 'Water Bottle', 12),
    ],
  }
}

const answers = {
  studio: { displayName: 'Northwind Yoga', timezone: 'Asia/Singapore', ownerEmail: 'owner@northwind.test', admins: [] },
  locations: [],
  defaultLocation: 'location-1',
  rooms: [],
  offSiteVenues: [],
  roomlessCapacity: 20,
  notWorkshopCategories: 'classes',
  workshopsMigrate: false,
  staffOnboarding: 'active',
  catalogue: { sell: [], merge: [], add: [], accessPassLocations: [], defaults: { credits: 1, validityDays: 30, ptSessionType: '1on1', unlimitedMonths: 1 } },
  history: null,
  outputs: { local: { slug: 'northwind' } },
} satisfies StudioAnswers

test('an option only Visits Remaining still knows is proposed with the terms it was held on; one only the sales know, with none', async () => {
  const reports = await retired()
  const proposed = proposeCatalogue(reports, asOf, { everySold: true })
  const of = (name: string) => proposed.find(p => p.name === name)
  const unlimited = of('Opening Offer - Unlimited 3')!
  assert.deepEqual([unlimited.kind, unlimited.durationMonths, unlimited.priceSgd, unlimited.migrate], ['unlimited', 3, 300, null])
  const four = of('Opening Offer - Bundle of 4')!
  assert.deepEqual([four.kind, four.credits, four.validityDays, four.priceSgd], ['credit_bundle', 4, 90, 80])
  const thirty = of('Early Class Pack - Bundle of 30')!
  assert.deepEqual([thirty.kind, thirty.credits, thirty.validityDays, thirty.priceSgd], ['credit_bundle', null, null, 600], 'no report shows its terms, so none are proposed')
  assert.equal(of('Water Bottle'), undefined, 'nothing says it is a package')
  assert.equal(of('Hill Retreat - Twin')!.migrate, 'skip')
  // A starter is what is on offer now, so none of these is in it.
  assert.ok(!proposeCatalogue(reports, asOf).some(p => /^Opening Offer|Early Class/.test(p.name!)))
})

test('fill archives them, never on sale, and leaves out one held under a workshop s category', async () => {
  const reports = await retired()
  const starter = starterConfig(reports, '2026-09-17T02:00:00+08:00')
  const c = fillConfigs(starter, answers, reportFacts(reports, asOf, { offSiteVenues: [] }), staffFacts(reports, asOf)).local!
  const migrate = (name: string) => c.catalogue.find((e: { name: string }) => e.name === name)?.migrate
  assert.deepEqual(
    ['Opening Offer - Unlimited 3', 'Opening Offer - Bundle of 4', 'Early Class Pack - Bundle of 30', 'Handstand Workshop - Old Rate', 'Hill Retreat - Twin'].map(migrate),
    ['legacy', 'legacy', 'legacy', 'skip', 'skip'],
  )
})

test('a sale of one comes across as a past package that ran when Visits Remaining says, and pays for its visits', async () => {
  const reports = await retired()
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: true }
  config.catalogue.push(
    { name: 'Opening Offer - Bundle of 4', mindbodyNames: ['Opening Offer - Bundle of 4'], migrate: 'legacy', kind: 'credit_bundle', credits: 4, validityDays: 30, priceSgd: 80 },
    { name: 'Early Class Pack - Bundle of 30', mindbodyNames: ['Early Class Pack - Bundle of 30'], migrate: 'legacy', kind: 'credit_bundle', credits: 1, validityDays: 30, priceSgd: 600 },
  )
  // In early September: past 30 days from the sale, and inside the run Mindbody gave it.
  const class_ = reports.attendance.find(a => a.date.month === 9 && a.date.day < 8 && /hatha/i.test(a.description))!
  const visit: AttendanceRow = { ...class_, clientId: RICK, option: 'Opening Offer - Bundle of 4', status: 'Signed in' }
  const { archive, ids, preflight } = mapStudio(
    { ...reports, attendance: [...reports.attendance.filter(a => a.clientId !== RICK), visit] },
    validateConfig(config),
    TENANT,
  )
  const pack = archive.rows.client_packages!.find(p => p.source_class_package_id === ids.class_packages!['Opening Offer - Bundle of 4'])!
  assert.deepEqual([pack.active, pack.amount_paid_sgd, pack.expires_at], [false, '80.00', '2026-09-07T15:59:59.000Z'])
  const paid = archive.rows.bookings!.filter(b => b.client_package_id === pack.id)
  assert.equal(paid.length, 1)

  // Terms nobody could read are said, not passed off as Mindbody's.
  const line = preflight.schedule.find(n => n.startsWith('catalogue: "Early Class Pack - Bundle of 30"'))!
  assert.match(line, /good for 30 day\(s\) here, and no report shows how long Mindbody gave it/)
  assert.ok(
    preflight.schedule.includes('catalogue: "Early Class Pack - Bundle of 30" (not sold) holds 1 credit(s) or session(s) here, and no report shows how many Mindbody gave: that figure is a default or typed by hand — confirm it with the studio'),
    preflight.schedule.join(' | '),
  )
  assert.ok(!preflight.schedule.some(n => n.startsWith('catalogue: "Opening Offer - Bundle of 4"') && /credit/.test(n)))
})
