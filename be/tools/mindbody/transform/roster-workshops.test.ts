import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { starterConfig, validateConfig } from './config'
import { reportFacts, staffFacts } from './facts'
import { fillConfigs, type StudioAnswers } from './fill'
import { mapStudio, type MindbodyReports } from './mapper'
import type { HoldingRow, RosterRow, SaleRow } from './readers'
import { readReports } from './transform'
import { dateOfIso } from './values'

/**
 * A past retreat the Staff Schedule no longer lists: only Schedule at a Glance
 * still shows who was on it. Its days come from there, so its places, who came
 * and what they paid come across. The retreat and its figures are invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const REPORTS = path.join(FIXTURES, 'reports')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const JANE = '100000001'
const RICK = '100000002'
const KIM = '100000005'
const day = (month: number, d: number) => ({ year: 2026, month, day: d, hour: 0, minute: 0, second: 0 })

const seat = (clientId: string, status = 'Completed'): RosterRow => ({
  date: day(7, 10),
  // Mindbody keeps a retreat as a placeholder with no length.
  start: { hour: 0, minute: 0 },
  end: { hour: 0, minute: 0 },
  description: 'Hill Retreat (3 Days)',
  staff: 'Instructor, Ivy',
  room: '',
  location: 'Main Hall',
  clientId,
  status,
  notes: '',
  scheduledBy: 'Olive Owner',
})
const place = (clientId: string): HoldingRow => ({
  clientId,
  serviceCategory: 'Hill Retreat 2026',
  option: 'Hill - Twin Room',
  firstActivation: day(6, 1),
  lastExpiration: day(8, 1),
  totalPaid: 0,
  purchased: { unlimited: false, count: 1 },
  remaining: { unlimited: false, count: 0 },
  unbooked: { unlimited: false, count: 0 },
})
const sale = (clientId: string, saleId: string, total: number): SaleRow => ({
  clientId,
  saleId,
  soldAt: day(6, 1),
  description: 'Hill - Twin Room',
  location: 'Main Hall',
  quantity: 1,
  total,
})

async function withRetreat(roster: RosterRow[] = [seat(JANE), seat(RICK, 'No-Show')]): Promise<MindbodyReports> {
  const reports = await readReports(REPORTS)
  return {
    ...reports,
    roster: [...reports.roster, ...roster],
    holdings: [...reports.holdings, place(JANE), place(RICK)],
    sales: [...reports.sales, sale(JANE, '9301', 900), sale(RICK, '9302', 850)],
  }
}

const answers = {
  studio: { displayName: 'Northwind Yoga', timezone: 'Asia/Singapore', ownerEmail: 'owner@example.test', admins: [] },
  locations: [{ key: 'location-1', name: 'Main Hall', mindbodyNames: [], mindbodyIds: ['1'], address: '', phone: '' }],
  defaultLocation: 'location-1',
  rooms: [],
  offSiteVenues: [],
  roomlessCapacity: 20,
  notWorkshopCategories: 'classes|main hall|class bundles|studio services|personal training|riverside|trial pass.*',
  workshopsMigrate: true,
  staffOnboarding: 'active',
  catalogue: { sell: [], merge: [], add: [], accessPassLocations: [], defaults: { credits: 1, validityDays: 30, ptSessionType: '1on1', unlimitedMonths: 1 } },
  history: null,
  outputs: { local: { slug: 'northwind' } },
} satisfies StudioAnswers

const filled = (reports: MindbodyReports) => {
  const asOf = dateOfIso('2026-09-17')
  const starter = starterConfig(reports, '2026-09-17T02:00:00+08:00')
  return fillConfigs(starter, answers, reportFacts(reports, asOf, { offSiteVenues: [] }), staffFacts(reports, asOf)).local!
}

test('fill proposes a past retreat only the roster shows, by the class everybody holding a place on it was on', async () => {
  const c = filled(await withRetreat())
  const w = c.workshops.find((x: { category: string }) => x.category === 'Hill Retreat 2026')
  assert.deepEqual(
    [w.migrate, w.classNames, w.capacity, w.tiers.map((t: { name: string }) => t.name)],
    [true, ['Hill Retreat (3 Days)'], 2, ['Hill - Twin Room']],
  )
  assert.ok(c.workshopCategories.includes('Hill Retreat 2026'))

  // A PT appointment under a category of its own is no workshop.
  const appointment = filled(await withRetreat([seat(JANE), seat(RICK)].map(s => ({ ...s, description: 'PT with a Guest' }))))
  assert.ok(!appointment.workshops.some((x: { classNames?: string[] }) => (x.classNames ?? []).length > 0))

  // Somebody on it who holds no place, and the class could be anything: nothing is tied to it.
  const crowd = filled(await withRetreat([seat(JANE), seat(RICK), seat(KIM)]))
  assert.ok(!crowd.workshops.some((x: { classNames?: string[] }) => (x.classNames ?? []).length > 0))
})

test('its days, places, attendance and money come from the roster and the sales', async () => {
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: true }
  config.workshopCategories.push('Hill Retreat 2026')
  config.workshops.push({
    category: 'Hill Retreat 2026',
    name: 'Hill Retreat',
    location: 'location-1',
    capacity: 2,
    migrate: true,
    classNames: ['Hill Retreat (3 Days)'],
    tiers: [{ name: 'Twin', mindbodyNames: ['Hill - Twin Room'], priceSgd: 900 }],
  })
  const { archive, ids, preflight } = mapStudio(await withRetreat(), validateConfig(config), TENANT)
  const retreat = archive.rows.workshops!.find(w => w.name === 'Hill Retreat')!
  assert.deepEqual(archive.rows.workshop_days!.filter(d => d.workshop_id === retreat.id).map(d => [d.starts_at, d.ends_at]), [
    ['2026-07-09T16:00:00.000Z', '2026-07-09T17:00:00.000Z'],
  ])
  const places = archive.rows.bookings!.filter(b => b.workshop_id === retreat.id)
  assert.deepEqual(
    places.map(b => [b.client_id === ids.clients![JANE] ? 'Jane' : 'Rick', b.amount_paid_sgd, b.check_in_state]).sort(),
    [['Jane', '900.00', 'attended'], ['Rick', '850.00', 'no_show']],
  )
  assert.equal(preflight.sales.months['2026-06']!.noSale, 0)
  assert.ok(!preflight.schedule.some(n => /Hill Retreat \(3 Days\)" ran/.test(n)), 'and it is not also a class nobody could place')
})
