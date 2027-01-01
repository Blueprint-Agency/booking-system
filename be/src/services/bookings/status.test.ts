import assert from 'node:assert/strict'
import test from 'node:test'
import type { RosterBooking } from './attendance-table'
import { attendanceTable } from './attendance-table'
import { statusOptions, type BookingStatus, type StatusFacts } from './status'
import { changeFromEvidence, isImported, type StatusEvidence } from './status-history'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const startsAt = new Date('2026-12-31T05:30:00Z')
const at = (ms: number) => new Date(startsAt.getTime() + ms)

const facts = (over: Partial<StatusFacts> = {}): StatusFacts => ({
  status: 'booked',
  kind: 'class',
  source: 'direct',
  sessionActive: true,
  startsAt,
  attendanceOpensAt: at(-30 * MINUTE),
  creditsUsed: 1,
  package: { voided: false, expiresAt: at(30 * DAY) },
  ...over,
})
const options = (over: Partial<StatusFacts>, now = at(MINUTE), mayCancel = true) => statusOptions(facts(over), { now, mayCancel })
const offered = (over: Partial<StatusFacts>, now?: Date, mayCancel?: boolean) => options(over, now, mayCancel).choices.map(c => c.to)

test('CHK-81 what a booking may become, once its class has started', () => {
  const matrix: Record<BookingStatus, BookingStatus[]> = {
    booked: ['attended', 'no_show', 'late_cancel', 'cancelled'],
    attended: ['booked', 'no_show', 'late_cancel', 'cancelled'],
    no_show: ['booked', 'attended', 'late_cancel', 'cancelled'],
    late_cancel: ['cancelled'],
    cancelled: [],
  }
  for (const [status, to] of Object.entries(matrix)) assert.deepEqual(offered({ status: status as BookingStatus }), to, status)
})

test('CHK-34 CHK-81 attended opens to the minute and never closes; a no-show waits for the start', () => {
  assert.deepEqual(offered({}, at(-30 * MINUTE - 1)), ['late_cancel', 'cancelled'])
  assert.deepEqual(options({}, at(-30 * MINUTE - 1)).blocked, [
    { to: 'attended', reason: 'attendance_not_open', at: at(-30 * MINUTE) },
  ])
  assert.deepEqual(offered({}, at(-30 * MINUTE)), ['attended', 'late_cancel', 'cancelled'])
  assert.deepEqual(offered({}, at(-1)), ['attended', 'late_cancel', 'cancelled'])
  assert.deepEqual(offered({}, at(0)), ['attended', 'no_show', 'late_cancel', 'cancelled'])
  assert.deepEqual(offered({}, at(400 * DAY)), ['attended', 'no_show', 'late_cancel', 'cancelled'])
  assert.deepEqual(offered({ status: 'attended' }, at(-DAY)), ['booked', 'late_cancel', 'cancelled'], 'a mark can always be taken back')
})

test('CHK-82 a private session and a ClassPass booking offer only what they allow; a cancelled class nothing but a Late cancel’s credit', () => {
  assert.deepEqual(offered({ kind: 'pt' }), ['attended', 'no_show'])
  assert.deepEqual(offered({ kind: 'pt', status: 'attended' }), ['booked', 'no_show'])
  assert.deepEqual(offered({ source: 'classpass', creditsUsed: 0, package: null }), ['attended', 'no_show', 'cancelled'])
  for (const status of ['booked', 'attended', 'no_show'] as const) assert.deepEqual(offered({ status, sessionActive: false }), [])
  assert.deepEqual(offered({ status: 'late_cancel', sessionActive: false }), ['cancelled'])
})

test('CHK-83 without Manage rosters, attendance is offered and no cancel is', () => {
  assert.deepEqual(offered({}, undefined, false), ['attended', 'no_show'])
  assert.deepEqual(options({ status: 'late_cancel' }, undefined, false), { choices: [], blocked: [] })
})

test('CXL-95 each change says what it does with the credit, and which ones ask first', () => {
  assert.deepEqual(
    options({ creditsUsed: 2 }).choices.map(c => [c.to, c.credit, c.credits, c.freesPlace, c.confirm]),
    [
      ['attended', 'kept', 2, false, false],
      ['no_show', 'kept', 2, false, true],
      ['late_cancel', 'kept', 2, true, true],
      ['cancelled', 'returned', 2, true, true],
    ],
  )
  const spentNothing = options({ creditsUsed: 0 }).choices
  assert.ok(spentNothing.every(c => c.credit === 'none'))
  const ended = options({ package: { voided: false, expiresAt: at(0) } }).choices.find(c => c.to === 'cancelled')!
  assert.deepEqual([ended.credit, ended.packageEnded], ['returned', true], 'as a staff cancel has always returned it')
  const refunded = options({ package: { voided: true, expiresAt: at(DAY) } }).choices.find(c => c.to === 'cancelled')!
  assert.equal(refunded.credit, 'none')
})

test('CXL-97 a Late cancel whose credit can’t go back says why; one that spent nothing is never stopped', () => {
  const blocked = (pkg: StatusFacts['package'], creditsUsed = 1) => options({ status: 'late_cancel', package: pkg, creditsUsed })
  assert.deepEqual(blocked(null).blocked, [{ to: 'cancelled', reason: 'no_package', at: null }])
  assert.deepEqual(blocked({ voided: true, expiresAt: at(DAY) }).blocked, [{ to: 'cancelled', reason: 'package_refunded', at: null }])
  assert.deepEqual(blocked({ voided: false, expiresAt: at(0) }).blocked, [{ to: 'cancelled', reason: 'package_ended', at: at(0) }])
  assert.deepEqual(blocked({ voided: false, expiresAt: null }).choices.map(c => c.credit), ['returned'], 'a package not started yet')
  assert.deepEqual(blocked(null, 0).choices.map(c => c.credit), ['none'])
  assert.deepEqual(blocked({ voided: false, expiresAt: at(0) }, 0).choices.map(c => c.credit), ['none'], 'an Unlimited Plan since ended')
})

const nothing: StatusEvidence = { checkIn: null, cancellation: null, noShow: null, imported: false, startsAt }

test('CHK-86 an older booking says only what its rows show', () => {
  assert.equal(changeFromEvidence('booked', nothing), null)
  const unknown = { from: 'booked', method: null, actor: null, staffName: null, at: null }
  for (const to of ['attended', 'no_show', 'late_cancel', 'cancelled'] as const) {
    assert.deepEqual(changeFromEvidence(to, nothing), { ...unknown, to })
  }
  assert.deepEqual(changeFromEvidence('attended', { ...nothing, checkIn: { method: 'qr', staffName: 'Mei', at: at(0) } }), {
    from: 'booked', to: 'attended', method: 'qr', actor: 'staff', staffName: 'Mei', at: at(0),
  })
  const cancelled = (source: 'client' | 'admin' | 'system' | 'classpass', staffName: string | null = null) => {
    const c = changeFromEvidence('cancelled', { ...nothing, cancellation: { source, staffName, at: at(5) } })!
    return [c.method, c.actor, c.staffName, c.at?.getTime()]
  }
  assert.deepEqual(cancelled('client'), ['client_app', 'client', null, at(5).getTime()])
  assert.deepEqual(cancelled('admin', 'Mei'), ['manual', 'staff', 'Mei', at(5).getTime()])
  assert.deepEqual(cancelled('admin'), [null, null, null, at(5).getTime()], 'nobody is named who was not recorded')
  assert.deepEqual(cancelled('system'), ['system', 'system', null, at(5).getTime()])
  assert.deepEqual(cancelled('classpass'), ['system', 'system', null, at(5).getTime()])
})

test('CHK-86 an imported visit’s stand-ins are not read as facts', () => {
  assert.equal(isImported({ bookedAt: startsAt, cancelledAt: null, startsAt }), true)
  assert.equal(isImported({ bookedAt: at(-DAY), cancelledAt: at(-DAY), startsAt }), true)
  assert.equal(isImported({ bookedAt: at(-DAY), cancelledAt: at(-5), startsAt }), false)
  const imported = { ...nothing, imported: true }
  const owner = { method: 'manual' as const, staffName: 'The Owner', at: startsAt }
  assert.equal(changeFromEvidence('attended', { ...imported, checkIn: owner })?.staffName, null)
  const late = (cancelledAt: Date) =>
    changeFromEvidence('late_cancel', { ...imported, cancellation: { source: 'client', staffName: null, at: cancelledAt } })!
  assert.deepEqual([late(at(-DAY)).method, late(at(-DAY)).actor, late(at(-DAY)).at], [null, 'client', at(-DAY)])
  assert.equal(late(startsAt).at, null, 'dated at the class when no report said when')
})

test('CHK-87 the table is one row per member, the live booking before a late cancel, the latest of two', () => {
  const b = (bookingId: string, name: string, status: BookingStatus, cancelledAt?: Date) =>
    ({ bookingId, clientId: name, name, status, cancellation: cancelledAt ? { cancelledAt } : null }) as unknown as RosterBooking
  const t = attendanceTable([
    b('1', 'Ann', 'late_cancel', at(1)),
    b('2', 'Ann', 'attended'),
    b('3', 'Ben', 'late_cancel', at(1)),
    b('4', 'Ben', 'late_cancel', at(9)),
    b('5', 'Ben', 'cancelled', at(20)),
    b('6', 'Cam', 'no_show'),
    b('7', 'Dee', 'cancelled', at(3)),
    b('8', 'Eli', 'booked'),
  ])
  assert.deepEqual(t.rows.map(r => r.bookingId), ['2', '6', '8', '4'])
  assert.deepEqual(t.cancelled.map(r => r.bookingId), ['5', '7', '1', '3'])
  assert.deepEqual(t.totals, { booked: 1, attended: 1, noShow: 1, lateCancel: 1 })
})
