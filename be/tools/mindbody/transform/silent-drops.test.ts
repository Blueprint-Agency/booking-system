import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { reportFacts } from './facts'
import { mapStudio, type MindbodyReports } from './mapper'
import { readAttendance, readBirthdays, type AttendanceRow } from './readers'
import { readReports } from './transform'

/**
 * What the reports hold and the archive cannot, or did not: said in the
 * preflight rather than dropped. And birthdays, which two reports do carry.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const REPORTS = path.join(FIXTURES, 'reports')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const JANE = '100000001'
const table = (rows: string[][]) => rows.map(cells => ({ cells, links: cells.map(() => null) }))

const mapped = (reports: MindbodyReports) => {
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: false }
  return mapStudio(reports, validateConfig(config), TENANT)
}

test('birthdays: day first, and Mindbody s 1 January 1900 is no birthday', async () => {
  const rows = table([
    ['Date', 'Client ID', 'Status', 'Birthday'],
    ['46000', JANE, 'Reserved', '31/12/1989'],
    ['46001', JANE, 'Reserved', '31/12/1989'],
    ['46000', '100000002', 'Reserved', '1/1/1900'],
    ['46000', '100000003', 'Reserved', '-'],
    ['46000', '100000004', 'Reserved', '1/1/2026'],
    ['46000', '100000005', 'Reserved', '5/6/1991'],
    ['46000', '100000005', 'Reserved', '6/5/1991'],
  ])
  assert.deepEqual(readBirthdays(rows), [
    { clientId: JANE, birthday: '1989-12-31' },
    { clientId: JANE, birthday: '1989-12-31' },
    { clientId: '100000004', birthday: '2026-01-01' },
    { clientId: '100000005', birthday: '1991-06-05' },
    { clientId: '100000005', birthday: '1991-05-06' },
  ])
  assert.deepEqual(readBirthdays(table([['Date', 'Client ID', 'Status']])), [], 'a report with no such column has none')

  const { archive, ids, preflight } = mapped({ ...(await readReports(REPORTS)), birthdays: readBirthdays(rows) })
  const dob = (id: string) => archive.rows.clients!.find(c => c.id === ids.clients![id])!.dob
  assert.equal(dob(JANE), '1989-12-31')
  assert.deepEqual(['100000002', '100000004', '100000005'].map(dob), [null, null, null])
  assert.ok(
    preflight.schedule.includes('members: 1 came across with a birthday; 2 more have one that cannot be right (this year or last, or two different ones), so came across with none: 100000004, 100000005'),
    preflight.schedule.join(' | '),
  )
})

test('two rows of one member who came to one class are one booking, and the second is counted', async () => {
  const reports = await readReports(REPORTS)
  const came = reports.attendance.find(a => a.clientId === JANE && a.status === 'Signed in' && /hatha/i.test(a.description))!
  const twice = mapped({ ...reports, attendance: [...reports.attendance, { ...came }] })
  const once = mapped(reports)
  assert.equal(twice.archive.rows.bookings!.length, once.archive.rows.bookings!.length)
  assert.ok(
    twice.preflight.schedule.includes(
      "history: 1 visit(s) are a second row for a member already on the class as having come (a guest, or signed in twice): the platform holds one place per member, so they are not in the attendance count",
    ),
    twice.preflight.schedule.join(' | '),
  )
  assert.ok(!once.preflight.schedule.some(n => /second row for a member/.test(n)))
})

test('a visit whose time is written to the second is read, and named where no class ran then', async () => {
  const rows = readAttendance(
    table([
      ['Date', 'Time', 'Type', 'Staff', 'Client ID', 'Pricing Option', 'Staff Paid', 'Late Cancel', 'No-show'],
      ['46213', '4:26:49 pm', 'Arrival', '', JANE, 'n/a', 'Yes', 'No', 'No'],
    ]),
  )
  assert.deepEqual(rows.map((r: AttendanceRow) => [r.description, r.start]), [['Arrival', { hour: 16, minute: 26 }]])
  const reports = await readReports(REPORTS)
  const { preflight } = mapped({ ...reports, attendance: [...reports.attendance, ...rows] })
  const facts = reportFacts({ ...reports, attendance: [...reports.attendance, ...rows] }, { year: 2026, month: 9, day: 17 }, { offSiteVenues: [] })
  assert.ok(!facts.classTypes.some(t => t.name === 'Arrival'), 'a front-desk check-in is no Class Type')
  assert.ok(preflight.schedule.some(n => /^history: 1 visit\(s\) on Arrival on 2026-07-10 at 16:26, which is not among the classes/.test(n)), preflight.schedule.join(' | '))
})

test('an Admin Mindbody says has left keeps their login, and the preflight asks about it', async () => {
  const reports = await readReports(REPORTS)
  const phoneBook = reports.phoneBook.map(p => (p.name === 'Frank Front' ? { ...p, active: false } : p))
  const { archive, ids, preflight } = mapped({ ...reports, phoneBook })
  const frank = archive.rows.staff_users!.find(s => s.id === ids.staff_users!['Frank Front'])!
  assert.deepEqual([frank.role, frank.status], ['admin', 'pending'], 'as before: the fixture invites him')
  const c = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  c.staffOnboarding = 'active'
  const lines = (book: typeof phoneBook) => mapStudio({ ...reports, phoneBook: book }, validateConfig(c), TENANT).preflight.schedule.filter(n => n.startsWith('staff:'))
  assert.deepEqual(lines(phoneBook), [
    'staff: 1 Admin(s) with a login are inactive in Mindbody: Frank Front <frank@example.test>. They come across able to sign in: ask the studio whether each still should',
  ])
  assert.deepEqual(lines(reports.phoneBook), [])
  assert.ok(!preflight.schedule.some(n => n.startsWith('staff:')))
})

test('addresses in the member list are counted, not imported', async () => {
  const reports = await readReports(REPORTS)
  const { preflight } = mapped({ ...reports, addresses: 3 })
  assert.ok(
    preflight.schedule.includes(
      "members: 3 have an address in Mindbody, which is not imported: the platform keeps one only as Billing details, which the member confirms. Keep the Mailing List report if the studio wants them",
    ),
    preflight.schedule.join(' | '),
  )
})
