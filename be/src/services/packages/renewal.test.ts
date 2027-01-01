import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ENDING_SOON_DAYS, renewalSigns, RUNNING_LOW_AT } from './renewal'

const ZONE = 'Asia/Singapore'
// 10:00 on 1 June at the studio.
const NOW = new Date('2026-06-01T02:00:00Z')

const bundle = (over: Partial<Parameters<typeof renewalSigns>[0]> = {}) => ({
  kind: 'credit_bundle' as const,
  expiresAt: new Date('2026-09-01T00:00:00Z'),
  creditsOrSessionsRemaining: 5,
  active: true,
  ...over,
})
const signs = (over: Partial<Parameters<typeof renewalSigns>[0]> = {}) => renewalSigns(bundle(over), ZONE, NOW)

test('CHK-45 a package with time and credits left shows no sign of renewal', () => {
  assert.deepEqual(signs(), { standing: 'running', endsSoon: false, runningLow: false })
})

test('CHK-45 ending soon is counted in days on the studio’s clock, the seventh day included', () => {
  assert.equal(ENDING_SOON_DAYS, 7)
  // The last minute of 8 June at the studio, then the first of 9 June: the same day in UTC.
  assert.equal(signs({ expiresAt: new Date('2026-06-08T15:59:00Z') }).endsSoon, true)
  assert.equal(signs({ expiresAt: new Date('2026-06-08T16:01:00Z') }).endsSoon, false)
})

test('CHK-45 a package past its end is expired, not ending soon or running low', () => {
  assert.deepEqual(signs({ expiresAt: new Date('2026-06-01T01:59:00Z'), creditsOrSessionsRemaining: 1 }), {
    standing: 'expired',
    endsSoon: false,
    runningLow: false,
  })
})

test('CHK-45 the last credit, and none at all, is running low', () => {
  assert.equal(RUNNING_LOW_AT, 1)
  assert.equal(signs({ creditsOrSessionsRemaining: 2 }).runningLow, false)
  assert.equal(signs({ creditsOrSessionsRemaining: 1 }).runningLow, true)
  assert.deepEqual(signs({ creditsOrSessionsRemaining: 0, active: false }), {
    standing: 'used_up',
    endsSoon: false,
    runningLow: true,
  })
})

test('CHK-45 a package whose last credit is spent still ends soon: its date is marked with none left', () => {
  const spent = { creditsOrSessionsRemaining: 0, active: false }
  assert.deepEqual(signs({ ...spent, expiresAt: new Date('2026-06-08T15:59:00Z') }), {
    standing: 'used_up',
    endsSoon: true,
    runningLow: true,
  })
  assert.equal(signs({ ...spent, expiresAt: new Date('2026-06-08T16:01:00Z') }).endsSoon, false)
})

test('CHK-45 an Unlimited Plan never runs low, and does end soon', () => {
  assert.deepEqual(
    signs({ kind: 'unlimited', creditsOrSessionsRemaining: null, expiresAt: new Date('2026-06-03T00:00:00Z') }),
    { standing: 'running', endsSoon: true, runningLow: false },
  )
})

test('CHK-45 a Dormant package has no end to come near, but can be down to its last session', () => {
  assert.deepEqual(signs({ kind: 'pt', expiresAt: null, creditsOrSessionsRemaining: 1 }), {
    standing: 'dormant',
    endsSoon: false,
    runningLow: true,
  })
})

test('CHK-45 a Voided package has ended, whatever its date or balance say', () => {
  const ended = { standing: 'ended', endsSoon: false, runningLow: false }
  for (const over of [
    { expiresAt: null },
    { expiresAt: new Date('2026-06-03T00:00:00Z') },
    { expiresAt: new Date('2026-05-01T00:00:00Z') },
    { creditsOrSessionsRemaining: 0 },
  ]) {
    assert.deepEqual(signs({ ...over, voided: true, active: false }), ended)
  }
})
