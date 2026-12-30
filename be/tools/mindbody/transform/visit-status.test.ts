import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { mapStudio, type MindbodyReports } from './mapper'
import type { AttendanceRow, RosterRow } from './readers'
import { readReports } from './transform'

/**
 * A member with more than one roster row at one minute: a class cancelled for
 * another, or for a private session; a row marked absent beside one signed in.
 * What each visit came to is read from its own row, and a visit made is made.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const REPORTS = path.join(FIXTURES, 'reports')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const JANE = '100000001'
const MEI = '100000008'

const mapped = (reports: MindbodyReports) => {
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: false }
  return mapStudio(reports, validateConfig(config), TENANT)
}
/** The attendance report's own row, which says only what the flags do. */
const flagged = (v: AttendanceRow, status = 'Signed in'): AttendanceRow => ({ ...v, status, fromFlags: true })
const rostered = (v: AttendanceRow, status: string, over: Partial<RosterRow> = {}): RosterRow => ({
  date: v.date,
  start: v.start,
  end: v.end,
  description: v.description,
  staff: v.staff,
  room: v.room,
  location: v.location,
  clientId: v.clientId,
  status,
  notes: '',
  scheduledBy: 'Client',
  ...over,
})

test('a class attended is attended, whatever the member did with another class at that minute', async () => {
  const reports = await readReports(REPORTS)
  const came = reports.attendance.find(a => a.clientId === JANE && a.status === 'Signed in' && /hatha/i.test(a.description))!
  for (const other of ['Late Cancel', 'Early Cancel', 'Absent']) {
    const { archive, ids } = mapped({
      ...reports,
      attendance: [...reports.attendance.filter(a => a !== came), flagged(came)],
      // The other class's row is read last.
      roster: [...reports.roster, rostered(came, 'Signed in'), rostered(came, other, { description: 'Vinyasa flow' })],
    })
    const at = archive.rows.classes!.find(c => c.starts_at === '2026-08-24T11:00:00.000Z')!.id
    const seat = archive.rows.bookings!.find(b => b.class_id === at && b.client_id === ids.clients![JANE])
    assert.deepEqual([seat?.state, seat?.check_in_state], ['confirmed', 'attended'], other)
  }
})

test('a visit after a plan was sold and before the start Mindbody shows now names that plan', async () => {
  const reports = await readReports(REPORTS)
  const came = reports.attendance.find(a => a.clientId === JANE && a.status === 'Signed in' && /hatha/i.test(a.description))!
  const option = 'Class Pack - Bundle of 20'
  const ada = '100000006'
  const on = (month: number, d: number) => ({ year: 2026, month, day: d, hour: 0, minute: 0, second: 0 })
  const sold = (saleId: string, soldAt: ReturnType<typeof on>) => ({ clientId: ada, saleId, soldAt, description: option, location: 'Main Hall', quantity: 1, total: 400 })
  // Sold on 1 August and used on the 24th; its start was moved to September when it was paused.
  const row = { client: 'Reuse, Ada', phone: '', option, activation: on(9, 1), expiration: on(9, 10), paid: 400, remaining: { unlimited: false as const, count: 0 } }
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.history = { from: '2026-06-01', purchases: true }
  const paidBy = (soldOn: ReturnType<typeof on>) => {
    const { archive, ids } = mapStudio(
      { ...reports, attendance: [...reports.attendance, { ...came, clientId: ada, option }], sales: [...reports.sales, sold('9100', soldOn)], optionSales: [...reports.optionSales, row] },
      validateConfig(config),
      TENANT,
    )
    const at = archive.rows.classes!.find(c => c.starts_at === '2026-08-24T11:00:00.000Z')!.id
    const seat = archive.rows.bookings!.find(b => b.class_id === at && b.client_id === ids.clients![ada])!
    return archive.rows.client_packages!.find(p => p.id === seat.client_package_id)?.amount_paid_sgd
  }
  assert.equal(paidBy(on(8, 1)), '400.00')
  assert.equal(paidBy(on(8, 30)), undefined, 'not yet bought, so it cannot have paid')
})

test('two rows on one class, one signed in and one absent, are one visit made', async () => {
  const reports = await readReports(REPORTS)
  const came = reports.attendance.find(a => a.clientId === JANE && a.status === 'Signed in' && /hatha/i.test(a.description))!
  const { archive, ids } = mapped({
    ...reports,
    attendance: [...reports.attendance.filter(a => a !== came), flagged(came), flagged(came, 'No Show')],
    roster: [...reports.roster, rostered(came, 'Signed in'), rostered(came, 'Absent')],
  })
  const at = archive.rows.classes!.find(c => c.starts_at === '2026-08-24T11:00:00.000Z')!.id
  assert.deepEqual(
    archive.rows.bookings!.filter(b => b.class_id === at && b.client_id === ids.clients![JANE]).map(b => b.check_in_state),
    ['attended'],
  )
})

test('a private session taken in place of a class cancelled late is a session held, and pays the trainer', async () => {
  const reports = await readReports(REPORTS)
  const session = reports.attendance.find(a => a.clientId === MEI && a.status === 'Signed in')!
  const { archive } = mapped({
    ...reports,
    // One report calls it "PT", the other "Personal Training / PT".
    attendance: [...reports.attendance.filter(a => a !== session), flagged(session)],
    roster: [...reports.roster, rostered(session, 'Completed'), rostered(session, 'Late Cancel', { description: 'Hatha' })],
    payroll: [...reports.payroll, { staff: session.staff, date: session.date, start: session.start, description: '', earnings: 60, table: 'appointment', rate: { name: 'PT', percent: null }, basePay: null }],
  })
  const held = archive.rows.pt_sessions!.find(s => s.starts_at === '2026-09-01T01:00:00.000Z')!
  assert.equal(held.lifecycle, 'active')
  assert.ok(Number(held.instructor_pay_sgd) > 0)
})
