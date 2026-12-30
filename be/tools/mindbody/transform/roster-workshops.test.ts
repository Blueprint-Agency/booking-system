import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { starterConfig, validateConfig } from './config'
import { reportFacts, staffFacts } from './facts'
import { fillConfigs, type StudioAnswers } from './fill'
import { mapStudio, renderPreflight, type MindbodyReports } from './mapper'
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

/** Two workshops a teacher ran under one category of their own, off the schedule since; the attendance report has who came, and by what. */
async function withTeachersOwn(): Promise<MindbodyReports> {
  const reports = await readReports(REPORTS)
  const ran = (clientId: string, date: ReturnType<typeof day>, description: string) => ({ ...seat(clientId), date, start: { hour: 14, minute: 0 }, end: { hour: 16, minute: 0 }, description, status: 'Signed in' })
  const roster = [
    ...[JANE, RICK].map(c => ran(c, day(3, 7), 'Back Care Workshop')),
    ...[JANE, KIM].map(c => ran(c, day(6, 6), 'Happy Hips Workshop')),
  ]
  const by = (name: string) => (name === 'Back Care Workshop' ? 'Back Care' : 'Hips (1 Day)')
  const bought = (clientId: string, saleId: string, option: string, soldAt: ReturnType<typeof day>, total: number) => ({ ...sale(clientId, saleId, total), description: option, soldAt })
  return {
    ...reports,
    roster: [...reports.roster, ...roster],
    attendance: [...reports.attendance, ...roster.map(r => ({ ...r, option: by(r.description), saleLocation: '' }))],
    holdings: [...reports.holdings, ...roster.map(r => ({ ...place(r.clientId), serviceCategory: 'Teacher Ivy', option: by(r.description) }))],
    sales: [
      ...reports.sales,
      bought(JANE, '9501', 'Back Care', day(3, 1), 60),
      bought(RICK, '9502', 'Back Care', day(3, 2), 60),
      bought(JANE, '9503', 'Hips (1 Day)', day(6, 1), 45),
      bought(KIM, '9504', 'Hips (1 Day)', day(6, 2), 45),
    ],
    salesByMonth: null,
  }
}

test('a class off the schedule that only one category s own options paid for is that category s workshop, each run by its own name', async () => {
  const reports = await withTeachersOwn()
  const c = filled(reports)
  const w = c.workshops.find((x: { category: string }) => x.category === 'Teacher Ivy')
  assert.deepEqual([w.migrate, w.classNames, w.tiers.map((t: { name: string }) => t.name).sort()], [true, ['Back Care Workshop', 'Happy Hips Workshop'], ['Back Care', 'Hips (1 Day)']])
  for (const option of ['Back Care', 'Hips (1 Day)']) assert.equal(c.catalogue.find((e: { name: string }) => e.name === option)?.migrate, 'skip')

  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-01-01', purchases: true }
  config.workshopCategories.push('Teacher Ivy')
  config.workshops.push(w)
  const { archive, ids, preflight } = mapStudio(reports, validateConfig(config), TENANT)
  const on = (name: string) => {
    const row = archive.rows.workshops!.find(x => x.name === name)!
    return archive.rows.bookings!.filter(b => b.workshop_id === row.id).map(b => [b.client_id, b.amount_paid_sgd, b.check_in_state]).sort()
  }
  const client = (id: string) => ids.clients![id]
  assert.deepEqual(on('Back Care Workshop'), [[client(JANE), '60.00', 'attended'], [client(RICK), '60.00', 'attended']].sort())
  assert.deepEqual(on('Happy Hips Workshop'), [[client(JANE), '45.00', 'attended'], [client(KIM), '45.00', 'attended']].sort())
  assert.deepEqual(preflight.sales.problems, [])

  // One visit on it paid by an ordinary pack, and it was a class.
  const walkIn = { ...reports.attendance.find(a => a.option === 'Back Care')!, clientId: '100000006', option: 'Class Pack - Bundle of 20' }
  const mixed = filled({ ...reports, attendance: [...reports.attendance, walkIn] })
  assert.deepEqual(mixed.workshops.find((x: { category: string }) => x.category === 'Teacher Ivy').classNames, ['Happy Hips Workshop'])
})

test('two workshops of one category weeks apart, with nothing in common in their names, are two; a place bought ahead is on its own', async () => {
  const reports = await withTeachersOwn()
  const hips = (d: { date: ReturnType<typeof day>; description: string }) => (d.description === 'Happy Hips Workshop' ? { date: day(3, 21) } : {})
  const close = {
    ...reports,
    roster: reports.roster.map(r => ({ ...r, ...hips(r as never) })),
    attendance: reports.attendance.map(a => ({ ...a, ...hips(a as never) })),
    // Both bought before the first of the two.
    sales: reports.sales.map(s => (s.description === 'Hips (1 Day)' ? { ...s, soldAt: day(3, 3) } : s)),
  } as MindbodyReports
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-01-01', purchases: true }
  config.workshopCategories.push('Teacher Ivy')
  config.workshops.push(filled(close).workshops.find((x: { category: string }) => x.category === 'Teacher Ivy'))
  const { archive, ids, preflight } = mapStudio(close, validateConfig(config), TENANT)
  const on = (name: string) => {
    const row = archive.rows.workshops!.find(x => x.name === name)!
    return archive.rows.bookings!.filter(b => b.workshop_id === row.id).map(b => [b.client_id, b.amount_paid_sgd]).sort()
  }
  assert.deepEqual(on('Back Care Workshop'), [[ids.clients![JANE], '60.00'], [ids.clients![RICK], '60.00']].sort())
  assert.deepEqual(on('Happy Hips Workshop'), [[ids.clients![JANE], '45.00'], [ids.clients![KIM], '45.00']].sort())
  assert.deepEqual(preflight.sales.problems, [])
})

test('an option of a workshop off the schedule that also paid for one still on it is a room type of both', async () => {
  const reports = await withTeachersOwn()
  const lake = { ...reports.schedule[0]!, serviceCategory: 'Lake Workshop', description: 'Lake Workshop', date: day(4, 11), start: { hour: 9, minute: 0 }, end: { hour: 10, minute: 0 } }
  const came = { ...reports.attendance.find(a => a.option === 'Back Care')!, clientId: KIM, date: lake.date, start: lake.start, end: lake.end, description: 'Lake Workshop' }
  const c = filled({
    ...reports,
    schedule: [...reports.schedule, lake],
    attendance: [...reports.attendance, came],
    sales: [...reports.sales, { ...sale(KIM, '9505', 80), description: 'Back Care', soldAt: day(4, 2) }],
  })
  const tiersOf = (category: string) =>
    c.workshops.find((w: { category: string }) => w.category === category).tiers.map((t: { name: string; priceSgd: number }) => [t.name, t.priceSgd])
  assert.deepEqual(tiersOf('Lake Workshop'), [['Back Care', 80]])
  assert.deepEqual(tiersOf('Teacher Ivy'), [['Back Care', 60], ['Hips (1 Day)', 45]])
})

test('an option two past workshops were sold by puts each sale on one place, by its date', async () => {
  const reports = await withTeachersOwn()
  const one = { ...reports, sales: reports.sales.map(s => (s.description === 'Back Care' ? { ...s, description: 'Hips (1 Day)' } : s)) }
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-01-01', purchases: true }
  const tiers = [{ name: 'A day', mindbodyNames: ['Hips (1 Day)', 'Back Care'], priceSgd: 60 }]
  config.workshopCategories.push('Back', 'Hips')
  config.workshops.push(
    { category: 'Back', name: 'Back', location: 'location-1', capacity: 9, migrate: true, classNames: ['Back Care Workshop'], tiers },
    { category: 'Hips', name: 'Hips', location: 'location-1', capacity: 9, migrate: true, classNames: ['Happy Hips Workshop'], tiers },
  )
  const { archive, ids } = mapStudio(one, validateConfig(config), TENANT)
  const jane = archive.rows.bookings!.filter(b => b.workshop_id && b.client_id === ids.clients![JANE])
  const paidFor = (name: string) => jane.find(b => b.workshop_id === archive.rows.workshops!.find(w => w.name === name)!.id)!.amount_paid_sgd
  assert.deepEqual([paidFor('Back'), paidFor('Hips')], ['60.00', '45.00'])
})

test('a workshop that does not come across and has money against it is the first thing the preflight says, returns and all', async () => {
  const reports = await readReports(REPORTS)
  // Sold, and mostly given back: Mindbody's holdings show nothing of it any more.
  const lake = (saleId: string, clientId: string, total: number) => ({ ...sale(clientId, saleId, total), description: 'Lake Hill Retreat - Twin', quantity: total < 0 ? -1 : 1 })
  const sales = [...reports.sales, lake('9401', JANE, 900), lake('9402', RICK, 900), lake('9403', RICK, -400)]
  const scheduled = { ...reports.schedule[0]!, serviceCategory: 'Lake Hill Yoga Retreat', description: 'Lake Hill', date: day(9, 1) }
  const given = { ...reports, sales, schedule: [...reports.schedule, scheduled] }

  const notes: string[] = []
  const asOf = dateOfIso('2026-09-17')
  const c = fillConfigs(starterConfig(given, '2026-09-17T02:00:00+08:00'), answers, reportFacts(given, asOf, { offSiteVenues: [] }), staffFacts(given, asOf), notes).local!
  assert.equal(c.workshops.find((w: { category: string }) => w.category === 'Lake Hill Yoga Retreat').migrate, false, 'the studio decides, not fill')
  assert.ok(
    notes.some(n => n.startsWith('workshop Lake Hill: MONEY AGAINST IT, AND NOT MIGRATED — 3 sale line(s) of "Lake Hill Retreat - Twin", 1800.00 sold and 400.00 returned')),
    notes.join(' | '),
  )

  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.workshopCategories.push('Lake Hill Yoga Retreat')
  config.workshops.push({ category: 'Lake Hill Yoga Retreat', name: 'Lake Hill', location: 'location-1', capacity: 1, migrate: false, tiers: [] })
  const { preflight } = mapStudio(given, validateConfig(config), TENANT)
  assert.deepEqual(preflight.workshopMoney, [
    'Lake Hill: 3 sale line(s) of "Lake Hill Retreat - Twin", 1800.00 sold and 400.00 returned, so 1400.00 is kept — not migrated (migrate: false)',
  ])
  const text = renderPreflight(preflight)
  assert.ok(text.indexOf('## DECIDE FIRST: money against a workshop that does not come across (1)') < text.indexOf('## Members with no email'))

  // Brought across, each place carries what the studio kept; one given back whole is no place.
  const whole = [...given.sales, lake('9404', KIM, 900), lake('9405', KIM, -900)]
  const tiers = [{ name: 'Twin', mindbodyNames: ['Lake Hill Retreat - Twin'], priceSgd: 900 }]
  const past = { ...config, history: { from: '2026-01-01', purchases: true }, workshops: [...config.workshops.slice(0, -1), { ...config.workshops.at(-1), migrate: true, tiers }] }
  const brought = mapStudio({ ...given, sales: whole }, validateConfig(past), TENANT)
  const lakeHill = brought.archive.rows.workshops!.find(w => w.name === 'Lake Hill')!
  assert.deepEqual(
    brought.archive.rows.bookings!.filter(b => b.workshop_id === lakeHill.id).map(b => b.amount_paid_sgd).sort(),
    ['500.00', '900.00'],
  )
  assert.deepEqual(brought.preflight.workshopMoney, [], 'and nothing is left out')

  // Money on no place is still said, though the workshop is there.
  const stranger = mapStudio({ ...given, sales: [...given.sales, lake('9406', '100000088', 700)] }, validateConfig(past), TENANT)
  assert.deepEqual(stranger.preflight.workshopMoney, [
    'Lake Hill: 1 sale line(s) of "Lake Hill Retreat - Twin", 700.00 sold and 0.00 returned, so 700.00 is kept — migrated, but on no place that came across',
  ])

  // Coming across with no day left to book is no better for whoever paid.
  config.workshops.at(-1).migrate = true
  config.workshops.at(-1).tiers = [{ name: 'Twin', mindbodyNames: ['Lake Hill Retreat - Twin'], priceSgd: 900 }]
  const undated = mapStudio({ ...given, schedule: reports.schedule }, validateConfig(config), TENANT)
  assert.match(undated.preflight.workshopMoney.join(), /^Lake Hill: 3 sale line\(s\).*— migrated, but Mindbody has no day of it to import$/)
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
