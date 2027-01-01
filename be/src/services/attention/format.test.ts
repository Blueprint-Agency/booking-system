import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatDayNamingYear } from './format'

const TZ = 'Asia/Singapore'

test('a day names its year only when that is not the current one, on the studio’s clock', () => {
  const classAt = new Date('2027-01-06T05:00:00Z')
  assert.equal(formatDayNamingYear(classAt, TZ, new Date('2027-01-01T04:00:00Z')), 'Wed 6 Jan')
  assert.equal(formatDayNamingYear(classAt, TZ, new Date('2026-12-31T04:00:00Z')), 'Wed 6 Jan 2027')
  // Already 2027 at the studio while it is still 31 December in UTC, for now and for the class alike.
  assert.equal(formatDayNamingYear(classAt, TZ, new Date('2026-12-31T17:00:00Z')), 'Wed 6 Jan')
  assert.equal(formatDayNamingYear(new Date('2026-12-31T17:00:00Z'), TZ, classAt), 'Fri 1 Jan')
})
