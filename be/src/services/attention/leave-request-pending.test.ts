import assert from 'node:assert'
import { test } from 'node:test'
import { toItem } from './leave-request-pending'
import type { AttentionContext } from './types'
import type { PendingLeaveForDecision } from '../leave/pending'

const context = (timezone: string, now: string): AttentionContext => ({
  tenantId: 't',
  staffId: 's',
  role: 'admin',
  permissions: new Set(),
  locations: [],
  timezone,
  now: new Date(now),
})

const request = (over: Partial<PendingLeaveForDecision> = {}): PendingLeaveForDecision => ({
  id: 'r1',
  applicantName: 'Anna',
  type: 'annual',
  startDate: '2026-10-16',
  endDate: '2026-10-16',
  halfDay: 'none',
  days: 1,
  createdAt: new Date('2026-10-10T00:00:00Z'),
  flag: null,
  ...over,
})

test('TEN-76 a pending leave request\'s deadline is the start of its first day on the studio\'s clock, which moves with daylight saving', () => {
  const sydney = context('Australia/Sydney', '2026-10-15T14:30:00Z')
  // Sydney on 16 October 2026 is UTC+11: midnight is 13:00 UTC on the 15th.
  assert.strictEqual(toItem(sydney, request()).deadlineAt?.toISOString(), '2026-10-15T13:00:00.000Z')
  // The same date before daylight saving began (4 October) is UTC+10.
  assert.strictEqual(toItem(sydney, request({ startDate: '2026-09-16', endDate: '2026-09-16' })).deadlineAt?.toISOString(), '2026-09-15T14:00:00.000Z')
  // A Singapore studio's midnight is 16:00 UTC the day before.
  const singapore = context('Asia/Singapore', '2026-10-15T14:30:00Z')
  assert.strictEqual(toItem(singapore, request()).deadlineAt?.toISOString(), '2026-10-15T16:00:00.000Z')
})

test('TEN-77 "starts today" counts the studio\'s calendar days: 00:30 in Sydney is the evening before in Singapore', () => {
  const now = '2026-10-15T14:30:00Z'
  assert.strictEqual(toItem(context('Australia/Sydney', now), request()).detail, 'Annual · 16 Oct · starts today')
  assert.strictEqual(toItem(context('Asia/Singapore', now), request()).detail, 'Annual · 16 Oct · starts in 1 day')
})

test('ATN-220 a leave request names the person, then its type and dates in one short range, and says when it starts only within a week', () => {
  const ctx = context('Asia/Singapore', '2026-10-01T04:00:00Z')
  const item = (over: Partial<PendingLeaveForDecision>) => toItem(ctx, request(over))
  assert.strictEqual(item({}).title, 'Leave request: Anna')
  assert.strictEqual(item({ startDate: '2026-10-18', endDate: '2026-10-20' }).detail, 'Annual · 18–20 Oct')
  assert.strictEqual(item({ startDate: '2026-10-30', endDate: '2026-11-02' }).detail, 'Annual · 30 Oct – 2 Nov')
  assert.strictEqual(item({ startDate: '2026-12-30', endDate: '2027-01-02' }).detail, 'Annual · 30 Dec – 2 Jan 2027')
  assert.strictEqual(item({ startDate: '2027-01-05', endDate: '2027-01-06' }).detail, 'Annual · 5–6 Jan 2027')
  assert.strictEqual(item({ startDate: '2026-10-08', endDate: '2026-10-08' }).detail, 'Annual · 8 Oct · starts in 7 days')
  assert.strictEqual(item({ startDate: '2026-10-09', endDate: '2026-10-09' }).detail, 'Annual · 9 Oct')
})
