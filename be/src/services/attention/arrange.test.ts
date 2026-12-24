import assert from 'node:assert/strict'
import { test } from 'node:test'
import { byUrgency, fairShare, isDueToday, type KindRow } from './arrange'

const now = new Date('2031-06-10T04:00:00Z')
const HOUR = 60 * 60 * 1000
const at = (hours: number) => new Date(now.getTime() + hours * HOUR)

/** A row of `kind` that arose `age` hours ago, due in `due` hours if it has a deadline. */
const row = (name: string, kind: string, age: number, due?: number): KindRow & { name: string } => ({
  name,
  kind,
  item: { occurredAt: at(-age), deadlineAt: due === undefined ? null : at(due) },
})
const names = (rows: Array<{ name: string }>) => rows.map(r => r.name)

test('ATN-221 a row is due today when its deadline is within 24 hours or has passed, and never without one', () => {
  const due = (hours?: number) => isDueToday(row('r', 'k', 1, hours).item, now)
  assert.equal(due(24), true)
  assert.equal(due(24.01), false)
  assert.equal(due(-30), true)
  assert.equal(due(), false)
})

test('ATN-222 rows are ordered soonest deadline first, then what is already late, then the rest oldest first', () => {
  const rows = [row('old', 'a', 500), row('late', 'b', 1, -5), row('later', 'c', 1, 9), row('soon', 'd', 1, 2), row('new', 'a', 3)]
  assert.deepEqual(names([...rows].sort(byUrgency(now))), ['soon', 'later', 'late', 'old', 'new'])
})

test('ATN-223 a group cut short shows a row of every kind before a second of any, still in order of urgency', () => {
  const queue = [1, 2, 3, 4, 5, 6].map(n => row(`queue ${n}`, 'queue', 100 - n))
  const rows = [...queue, row('refund', 'refund', 2), row('dated', 'dated', 1, 48)]
  assert.deepEqual(names(fairShare(rows, 5, now)), ['dated', 'queue 1', 'queue 2', 'queue 3', 'refund'])
  assert.deepEqual(names(fairShare(rows, 3, now)), ['dated', 'queue 1', 'refund'])
  assert.deepEqual(names(fairShare(rows, 1, now)), ['dated'], 'the limit is still the limit')
  assert.equal(fairShare(rows, 50, now).length, 8, 'nothing is cut that fits')
})
