import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, starterConfig, validateConfig } from './config'
import { reportFacts, staffFacts } from './facts'
import { fillConfigs, type StudioAnswers } from './fill'
import { mapStudio, renderPreflight, type MindbodyReports } from './mapper'
import type { HoldingRow, OptionSaleRow, SaleRow } from './readers'
import { readReports } from './transform'
import { dateOfIso } from './values'

/**
 * A teacher training, a course module or an event's ticket is a pricing option
 * like any other in Mindbody, and never paid for an ordinary class. A package
 * here books any class, so nobody arrives holding one. Everything is invented.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const ADA = '100000006'
const COURSE = '100-Hour Course'
const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
const asOf = dateOfIso('2026-09-17')
const unlimited = { unlimited: true as const }

const held: HoldingRow = {
  clientId: ADA,
  serviceCategory: 'Teacher Course',
  option: COURSE,
  firstActivation: day(2026, 7, 1),
  lastExpiration: day(2027, 6, 30),
  totalPaid: 3000,
  purchased: unlimited,
  remaining: unlimited,
  unbooked: unlimited,
}
const row: OptionSaleRow = { client: 'Reuse, Ada', phone: '', option: COURSE, activation: day(2026, 7, 1), expiration: day(2027, 6, 30), paid: 3000, remaining: unlimited }
const sale: SaleRow = { clientId: ADA, saleId: '9100', soldAt: day(2026, 7, 1), description: COURSE, location: 'Main Hall', quantity: 1, total: 3000 }

async function course(): Promise<MindbodyReports> {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  return { ...reports, holdings: [...reports.holdings, held], optionSales: [...reports.optionSales, row], sales: [...reports.sales, sale], salesByMonth: null }
}
const configWith = (classes?: boolean, over: Record<string, unknown> = {}) => {
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: true }
  config.catalogue.push({ name: COURSE, mindbodyNames: [COURSE], migrate: 'legacy', kind: 'unlimited', durationMonths: 12, priceSgd: 3000, ...(classes === undefined ? {} : { classes }), ...over })
  return config
}

test('an option that books no class is nobody s live package; its sale is a past purchase in its own month, and its holder is named', async () => {
  const { archive, ids, preflight } = mapStudio(await course(), validateConfig(configWith(false)), TENANT)
  const theirs = archive.rows.client_packages!.filter(p => p.source_class_package_id === ids.class_packages![COURSE])
  assert.deepEqual(
    theirs.map(p => [p.client_id, p.active, p.amount_paid_sgd, p.purchased_at, p.expires_at]),
    [[ids.clients![ADA], false, '3000.00', '2026-06-30T16:00:00.000Z', '2026-09-17T15:59:59.000Z']],
  )
  assert.deepEqual(preflight.heldNoClasses, [`${COURSE}: 1 member(s), 3000.00 paid — Ada Reuse (${ADA})`])
  assert.match(renderPreflight(preflight), /## DECIDE FIRST: courses, workshops and event tickets still held \(1\)/)
  assert.ok(preflight.notMigrated.some(n => n.clientId === ADA && n.option === COURSE))
  assert.ok(!preflight.schedule.some(n => n.includes(COURSE) && n.includes('add it by hand')))
  assert.deepEqual(preflight.sales.problems, [])
})

test('without the flag it is a live package, as any option is', async () => {
  const { archive, ids, preflight } = mapStudio(await course(), validateConfig(configWith()), TENANT)
  const theirs = archive.rows.client_packages!.filter(p => p.source_class_package_id === ids.class_packages![COURSE])
  assert.deepEqual(theirs.map(p => p.active), [true])
  assert.deepEqual(preflight.heldNoClasses, [])
})

test('one that books no class cannot be on sale', () => {
  assert.throws(() => validateConfig(configWith(false, { migrate: 'sell' })), (e: unknown) => e instanceof ConfigError && /it pays for no class/.test(e.message))
})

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

test('fill flags what is held and never paid for a class, and nothing that has', async () => {
  const reports = await course()
  const starter = starterConfig(reports, '2026-09-17T02:00:00+08:00')
  const flagged = (r: MindbodyReports, notes?: string[]) =>
    fillConfigs(starter, answers, reportFacts(r, asOf, { offSiteVenues: [] }), staffFacts(r, asOf), notes)
      .local!.catalogue.filter((e: { classes?: boolean }) => e.classes === false)
      .map((e: { name: string }) => e.name)
  const notes: string[] = []
  assert.ok(flagged(reports, notes).includes(COURSE))
  assert.ok(notes.some(n => n.startsWith('catalogue: "') && n.includes(COURSE) && /never paid for an ordinary class/.test(n)))

  const visit = reports.attendance[0]!
  const paidBy = (date: ReturnType<typeof day>) => ({ ...reports, attendance: [...reports.attendance, { ...visit, date, option: COURSE }] })
  assert.ok(!flagged(paidBy(day(2026, 9, 10))).includes(COURSE), 'it paid for a class last week')
  assert.ok(flagged(paidBy(day(2025, 9, 10))).includes(COURSE), 'one day long ago is an event')
})
