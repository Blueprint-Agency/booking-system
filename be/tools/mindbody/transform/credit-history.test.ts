import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { mapCreditHistory } from './credit-history'
import { mapStudio } from './mapper'
import { readReports } from './transform'

/**
 * The Credit history an imported package opens with (`./credit-history.ts`),
 * and the balance and clock of a pack read off the register with a class
 * already booked on it.
 */

const FIXTURES = path.join(__dirname, 'fixtures')
const TENANT = '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a'
const config = () => validateConfig(JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')))

type Row = Record<string, unknown>
const visit = (id: string, at: string, more: Row = {}): Row => ({
  id,
  client_package_id: 'pack',
  credits_or_sessions_used: 1,
  booked_at: at,
  check_in_state: 'checked_in',
  ...more,
})
const history = (o: { left: number | null; bookings: Row[]; cancellations?: Row[]; pkg?: Row }) =>
  mapCreditHistory({
    clientPackages: [
      { id: 'pack', client_id: 'jane', source_class_package_id: 'ten', source_pt_package_id: null, credits_or_sessions_remaining: o.left, purchased_at: '2026-08-01T02:00:00.000Z', ...o.pkg },
    ],
    classPackages: [{ id: 'ten', credits: 10 }, { id: 'plan', credits: null }],
    ptPackages: [{ id: 'pt', num_sessions: 5 }],
    bookings: o.bookings,
    cancellations: o.cancellations ?? [],
    tenantId: TENANT,
    timezone: 'Asia/Singapore',
    asOf: new Date('2026-09-17T02:00:00+08:00'),
    id: (kind, key) => `${kind}:${key}`,
  }).creditMovements
const told = (rows: Row[]) => rows.map(r => [r.booking_id, r.cause, r.delta, r.balance_after, r.actor])

test('visits that account for the balance are the history: each with what was left, and a forfeit after its booking', () => {
  const rows = history({
    left: 6,
    bookings: [
      visit('late', '2026-08-04T01:00:00.000Z', { check_in_state: 'pending' }),
      visit('came', '2026-08-02T01:00:00.000Z'),
      visit('missed', '2026-08-03T01:00:00.000Z', { check_in_state: 'no_show' }),
      visit('byStaff', '2026-08-05T01:00:00.000Z', { check_in_state: 'pending' }),
    ],
    cancellations: [
      // Filed as the studio's to spare the member's cap, with nobody named: not a Staff cancel.
      { booking_id: 'late', source: 'admin', cancelled_by_staff_id: null, cancelled_at: '2026-08-04T01:00:00.000Z' },
      { booking_id: 'byStaff', source: 'admin', cancelled_by_staff_id: 'amy', cancelled_at: '2026-08-05T01:00:00.000Z' },
    ],
  })
  assert.deepEqual(told(rows), [
    ['came', 'booked', -1, 9, 'system'],
    ['missed', 'booked', -1, 8, 'system'],
    ['missed', 'no_show', 0, 8, 'system'],
    ['late', 'booked', -1, 7, 'system'],
    ['late', 'kept', 0, 7, 'system'],
    ['byStaff', 'booked', -1, 6, 'system'],
    ['byStaff', 'kept', 0, 6, 'staff'],
  ])
  const times = rows.map(r => String(r.created_at))
  assert.deepEqual(times, [...new Set(times)].sort(), 'no two share a moment, so newest first reads them in order')
})

test('visits that do not add up invent nothing: one opening row, with the balance at the download', () => {
  const opening = [[null, 'opening', 0, 7, 'system']]
  const rows = history({ left: 7, bookings: [visit('one', '2026-08-02T01:00:00.000Z')] })
  assert.deepEqual(told(rows), opening)
  assert.equal(rows[0]!.created_at, '2026-09-16T18:00:00.000Z')
  // They add up, but the first came before the package was sold, so something else paid for it.
  const early = ['2026-07-02', '2026-08-02', '2026-08-03'].map(d => visit(d, `${d}T01:00:00.000Z`))
  assert.deepEqual(told(history({ left: 7, bookings: early })), opening)
})

test('an unused pack has nothing to tell, and an Unlimited Plan has no balance to tell it of', () => {
  assert.deepEqual(history({ left: 10, bookings: [] }), [])
  assert.deepEqual(history({ left: null, bookings: [visit('one', '2026-08-02T01:00:00.000Z', { credits_or_sessions_used: 0 })], pkg: { source_class_package_id: 'plan' } }), [])
})

test('a pack only the register has, with a class already booked on it, keeps the register s balance and has started', async () => {
  const reports = await readReports(path.join(FIXTURES, 'reports'))
  const jane = '100000001'
  const day = (year: number, month: number, d: number) => ({ year, month, day: d, hour: 0, minute: 0, second: 0 })
  // All Jane holds: a pack of 20 bought to start with the class she has booked. Mindbody's register
  // has taken that class off already, and Visits Remaining lists no pack that has not started.
  const isJanes = (s: { client: string }) => s.client === 'Doe, Jane'
  const bought = reports.optionSales.find(s => isJanes(s) && /bundle of 20/i.test(s.option))!
  const { archive, ids } = mapStudio(
    {
      ...reports,
      holdings: reports.holdings.filter(h => h.clientId !== jane),
      optionSales: [
        ...reports.optionSales.filter(s => !isJanes(s)),
        { ...bought, activation: day(2090, 1, 2), expiration: day(2090, 5, 2), remaining: { unlimited: false, count: 19 } },
      ],
    },
    config(),
    TENANT,
  )
  const pack = archive.rows.client_packages!.find(p => p.id === ids.client_packages![`${jane}/Class Pack - Bundle of 20`])!
  const booked = archive.rows.bookings!.filter(b => b.client_package_id === pack.id)
  assert.equal(booked.length, 1, 'her class on 2 January')
  assert.equal(pack.credits_or_sessions_remaining, 19, 'the booking is not taken off twice')
  assert.equal(pack.expires_at, '2090-05-02T15:59:59.000Z')
  assert.deepEqual(
    told(archive.rows.credit_movements!.filter(m => m.client_package_id === pack.id)),
    [[booked[0]!.id, 'booked', -1, 19, 'system']],
  )
})
