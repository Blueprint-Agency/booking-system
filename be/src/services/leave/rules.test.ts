import assert from 'node:assert'
import { test } from 'node:test'
import {
  COMMITTED_STATUSES,
  HALF_DAY_BOUNDARY_HOUR,
  MEDICAL_BACKDATE_DAYS,
  SUPPORTING_DOCUMENT_MAX_BYTES,
  TAKEN_STATUSES,
  checkAdminLeaveDecision,
  checkLeaveCaps,
  checkSupportingDocument,
  checkLeaveSubmission,
  checkOwnLeaveTransition,
  checkRequestTakesDocument,
  countLeaveDays,
  carriedBack,
  carriedDays,
  clipWindow,
  futureConflicts,
  leaveCapExceedance,
  leaveCapWarning,
  leaveCoversStart,
  leavePoolFigures,
  leaveWindow as leaveWindowIn,
  leaveYearOf,
  peakLeaveAway,
  supportingDocumentKey,
  checkRemainingAdjustment,
  poolDays,
  poolForRemaining,
  sumLeaveDays,
  type LeaveCapPeer,
  type LeaveDaysRow,
  type LeaveHalfDay,
  type LeaveType,
} from './rules'
import { localDate } from '../../lib/studio-time'

/** The zone the Singapore-dated cases below are written in; Sydney's own cases name `SYDNEY`. */
const SINGAPORE = 'Asia/Singapore'
const SYDNEY = 'Australia/Sydney'
const leaveWindow = (from: string, to: string, halfDay: LeaveHalfDay = 'none') =>
  leaveWindowIn(SINGAPORE, from, to, halfDay)

// -- day counting: inclusive of both ends ------------------------------------
test('LEV-28 a range consumes one day per calendar date, both ends included, a Sunday inside it too', () => {
  assert.strictEqual(countLeaveDays('2026-08-12', '2026-08-12'), 1, 'a single date is one day')
  assert.strictEqual(countLeaveDays('2026-08-12', '2026-08-14'), 3, 'both endpoints count')
  // a Sunday inside a range still costs a day — there is no working pattern:
  // Friday 14 Aug 2026 to Monday 17 Aug is four days, Saturday and Sunday included
  assert.strictEqual(new Date('2026-08-16T00:00:00Z').getUTCDay(), 0, '16 Aug 2026 is a Sunday')
  assert.strictEqual(countLeaveDays('2026-08-14', '2026-08-17'), 4)
  // month and year boundaries
  assert.strictEqual(countLeaveDays('2026-01-31', '2026-02-01'), 2)
  assert.strictEqual(countLeaveDays('2026-12-31', '2027-01-01'), 2)
  // leap day is a day like any other
  assert.strictEqual(countLeaveDays('2028-02-28', '2028-03-01'), 3)
  // a backwards range is not a range
  assert.ok(countLeaveDays('2026-08-14', '2026-08-12') < 1)
})

test('LEV-29 a morning or afternoon half day on a single date consumes 0.5', () => {
  // a half day costs half a day, whichever half it is
  assert.strictEqual(countLeaveDays('2026-08-12', '2026-08-12', 'morning'), 0.5)
  assert.strictEqual(countLeaveDays('2026-08-12', '2026-08-12', 'afternoon'), 0.5)
  assert.strictEqual(countLeaveDays('2026-08-12', '2026-08-12', 'none'), 1)
})

// -- the leave year is the year the request starts in -------------------------
{
  assert.strictEqual(leaveYearOf('2026-08-12'), 2026)
  // a range crossing new year counts wholly against the year it began
  assert.strictEqual(leaveYearOf('2026-12-30'), 2026)
}

// -- a full leave day is the whole Singapore day, and no more -----------------
test('LEV-35 a full leave day covers the whole Singapore day and does not bleed into the next at the UTC boundary', () => {
  const w = leaveWindow('2026-08-12', '2026-08-12')
  assert.strictEqual(w.startsAt.toISOString(), '2026-08-11T16:00:00.000Z', 'starts at SGT midnight')
  assert.strictEqual(w.endsAt.toISOString(), '2026-08-12T16:00:00.000Z', 'ends at the next SGT midnight')
  // a class at 23:00 SGT on the leave day is inside the window...
  const lateClass = Date.parse('2026-08-12T15:00:00.000Z') // 23:00 SGT
  assert.ok(lateClass >= w.startsAt.getTime() && lateClass < w.endsAt.getTime())
  // ...and one at 00:30 SGT the NEXT day is not: the window must not bleed over
  const nextMorning = Date.parse('2026-08-12T16:30:00.000Z') // 00:30 SGT on the 13th
  assert.ok(nextMorning >= w.endsAt.getTime())

  const range = leaveWindow('2026-08-12', '2026-08-14')
  assert.strictEqual(range.endsAt.toISOString(), '2026-08-14T16:00:00.000Z')
})

// -- a half day is that half of the Singapore day, split at 13:00 -------------
test('LEV-32 morning leave runs from the start of the Singapore day to 13:00, afternoon from 13:00 to its end', () => {
  assert.strictEqual(HALF_DAY_BOUNDARY_HOUR, 13)
  const boundary = '2026-08-12T05:00:00.000Z' // 13:00 SGT

  const am = leaveWindow('2026-08-12', '2026-08-12', 'morning')
  assert.strictEqual(am.startsAt.toISOString(), '2026-08-11T16:00:00.000Z', 'from SGT midnight')
  assert.strictEqual(am.endsAt.toISOString(), boundary, 'to 13:00 SGT')

  const pm = leaveWindow('2026-08-12', '2026-08-12', 'afternoon')
  assert.strictEqual(pm.startsAt.toISOString(), boundary, 'from 13:00 SGT')
  assert.strictEqual(pm.endsAt.toISOString(), '2026-08-12T16:00:00.000Z', 'to the next SGT midnight')

  // the two halves meet exactly and together cover the whole day, no more
  const full = leaveWindow('2026-08-12', '2026-08-12')
  assert.strictEqual(am.endsAt.getTime(), pm.startsAt.getTime())
  assert.strictEqual(am.startsAt.getTime(), full.startsAt.getTime())
  assert.strictEqual(pm.endsAt.getTime(), full.endsAt.getTime())

  // an event that CROSSES 13:00 sits inside both halves — 12:30–13:30 SGT
  const straddle = {
    startsAt: new Date('2026-08-12T12:30:00+08:00'),
    endsAt: new Date('2026-08-12T13:30:00+08:00'),
  }
  const within = (w: { startsAt: Date; endsAt: Date }) =>
    w.startsAt < straddle.endsAt && w.endsAt > straddle.startsAt
  assert.ok(within(am), 'a class over the boundary is partly in the morning')
  assert.ok(within(pm), 'and partly in the afternoon')
})

// -- the picker's question: is this instructor free to take THIS class? -------
test('LEV-106 the picker finds a morning-leave instructor unavailable for a 09:00 class and available for a 15:00 one', () => {
  // a morning-leave instructor is unavailable for a 09:00 class...
  assert.strictEqual(leaveCoversStart('morning', '09:00'), true)
  // ...and available for a 15:00 one
  assert.strictEqual(leaveCoversStart('morning', '15:00'), false)
  // the minute before the boundary is still the morning, the boundary is not
  assert.strictEqual(leaveCoversStart('morning', '12:59'), true)
  assert.strictEqual(leaveCoversStart('morning', '13:00'), false)
})

test('LEV-107 the picker finds an afternoon-leave instructor available at 09:00 and unavailable from exactly 13:00', () => {
  assert.strictEqual(leaveCoversStart('afternoon', '09:00'), false)
  assert.strictEqual(leaveCoversStart('afternoon', '15:00'), true)
  // the boundary itself belongs to the afternoon, the same half-open split
  // leaveWindow makes: morning ends AT 13:00, so a class starting then is in
  // the afternoon
  assert.strictEqual(leaveCoversStart('afternoon', '13:00'), true)
  assert.strictEqual(leaveCoversStart('afternoon', '12:59'), false)
})

test('LEV-108 with only a date and no start time, a half-day instructor is not refused by the picker and stays selectable', () => {
  // with no start time known, a half day is not a refusal: the screen has only a
  // date, so the instructor is labelled and stays pickable
  for (const halfDay of ['morning', 'afternoon'] as const) {
    assert.strictEqual(leaveCoversStart(halfDay, undefined), false)
    assert.strictEqual(leaveCoversStart(halfDay, ''), false)
    assert.strictEqual(leaveCoversStart(halfDay, 'not a time'), false)
  }
  // a whole day off is the exception: it covers every class, even when no time
  // is known at all
  for (const t of ['00:00', '09:00', '13:00', '23:30', '', undefined]) {
    assert.strictEqual(leaveCoversStart('none', t), true)
  }
})

// -- the picker is laxer than the server, never stricter ----------------------
{

  // The straddling class — 12:30 to 13:30 — sits in BOTH halves, so the server
  // refuses it on either half day. This question reads the START only, so it
  // says "away" for the morning and "free" for the afternoon: a hint may be
  // laxer than the server, never stricter.
  const straddle = {
    startsAt: new Date('2026-08-12T12:30:00+08:00'),
    endsAt: new Date('2026-08-12T13:30:00+08:00'),
  }
  const serverRefuses = (halfDay: 'morning' | 'afternoon') => {
    const w = leaveWindow('2026-08-12', '2026-08-12', halfDay)
    return w.startsAt < straddle.endsAt && w.endsAt > straddle.startsAt
  }
  assert.ok(serverRefuses('morning') && serverRefuses('afternoon'), 'the straddle clashes with both halves')
  assert.strictEqual(leaveCoversStart('morning', '12:30'), true)
  assert.strictEqual(leaveCoversStart('afternoon', '12:30'), false, 'the hint stays out of the server’s way')

  // ...and never the other way round: everything this refuses, the server would
  // have refused too — otherwise the picker would be hiding a bookable slot
  for (const halfDay of ['none', 'morning', 'afternoon'] as const) {
    for (const t of ['00:00', '08:00', '12:59', '13:00', '18:00', '23:00']) {
      if (!leaveCoversStart(halfDay, t)) continue
      const w = leaveWindow('2026-08-12', '2026-08-12', halfDay)
      const startsAt = new Date(`2026-08-12T${t}:00+08:00`)
      const endsAt = new Date(startsAt.getTime() + 3_600_000)
      assert.ok(
        w.startsAt < endsAt && w.endsAt > startsAt,
        `${halfDay} leave must really clash with a class at ${t}`,
      )
    }
  }
}

// -- "today" is a day on the studio's clock, not a UTC one --------------------
{
  // 23:00 UTC on the 11th is already the 12th in Singapore, and at 10:00 in Sydney
  assert.strictEqual(localDate(SINGAPORE, new Date('2026-08-11T23:00:00.000Z')), '2026-08-12')
  assert.strictEqual(localDate(SINGAPORE, new Date('2026-08-11T15:00:00.000Z')), '2026-08-11')
  assert.strictEqual(localDate(SYDNEY, new Date('2026-08-11T15:00:00.000Z')), '2026-08-12')
}

// -- the same windows on a Sydney studio's clock ------------------------------
test('TEN-66 a leave day and its Half Day boundary are Sydney\'s own: 14:00 UTC to 14:00 UTC, split at 03:00 UTC, and 23 or 25 hours on a daylight-saving day', () => {
  const full = leaveWindowIn(SYDNEY, '2026-08-12', '2026-08-12')
  assert.strictEqual(full.startsAt.toISOString(), '2026-08-11T14:00:00.000Z')
  assert.strictEqual(full.endsAt.toISOString(), '2026-08-12T14:00:00.000Z')
  const am = leaveWindowIn(SYDNEY, '2026-08-12', '2026-08-12', 'morning')
  const pm = leaveWindowIn(SYDNEY, '2026-08-12', '2026-08-12', 'afternoon')
  assert.strictEqual(am.endsAt.toISOString(), '2026-08-12T03:00:00.000Z', '13:00 in Sydney')
  assert.strictEqual(pm.startsAt.toISOString(), am.endsAt.toISOString(), 'the halves meet exactly')
  assert.strictEqual(am.startsAt.getTime(), full.startsAt.getTime())
  assert.strictEqual(pm.endsAt.getTime(), full.endsAt.getTime())

  // Spring forward on Sunday 4 October 2026: 23 hours, and 13:00 is UTC+11
  const spring = leaveWindowIn(SYDNEY, '2026-10-04', '2026-10-04')
  assert.strictEqual((spring.endsAt.getTime() - spring.startsAt.getTime()) / 3_600_000, 23)
  assert.strictEqual(leaveWindowIn(SYDNEY, '2026-10-04', '2026-10-04', 'morning').endsAt.toISOString(), '2026-10-04T02:00:00.000Z')
  // Fall back on Sunday 5 April 2026: 25 hours, and 13:00 is UTC+10
  const autumn = leaveWindowIn(SYDNEY, '2026-04-05', '2026-04-05')
  assert.strictEqual((autumn.endsAt.getTime() - autumn.startsAt.getTime()) / 3_600_000, 25)
  assert.strictEqual(leaveWindowIn(SYDNEY, '2026-04-05', '2026-04-05', 'afternoon').startsAt.toISOString(), '2026-04-05T03:00:00.000Z')
  // A run of days: from the first midnight to the midnight after the last, across the change
  const run = leaveWindowIn(SYDNEY, '2026-10-03', '2026-10-05')
  assert.strictEqual(run.startsAt.toISOString(), '2026-10-02T14:00:00.000Z')
  assert.strictEqual(run.endsAt.toISOString(), '2026-10-05T13:00:00.000Z')
})

test('TEN-66 a cap or conflict refusal and the admins\' warning name the day on the studio\'s clock: Sydney\'s midnight is still the evening before in Singapore', () => {
  // Bob is away on 18 August; the applicant asks for the same day. The peak is the window's start:
  // midnight on the 18th in Sydney, which is 14:00 UTC on the 17th.
  const day = (timezone: string) => leaveWindowIn(timezone, '2026-08-18', '2026-08-18')
  const input = (timezone: string, type: LeaveType) => ({
    type,
    conflictPartnerIds: ['Bob'],
    window: day(timezone),
    timezone,
    peers: [{ instructorId: 'Bob', instructorName: 'Bob', type: 'annual' as const, ...day(timezone) }],
    studyCap: 1,
  })
  const refusal = checkLeaveCaps(input(SYDNEY, 'annual'))
  assert.ok(!refusal.ok && refusal.message.includes('already on leave on 18 Aug 2026.'), JSON.stringify(refusal))
  assert.ok(leaveCapWarning(input(SYDNEY, 'medical')).includes('also away on 18 Aug 2026.'))
  // The same instant read on Singapore's clock is the 17th: the zone passed in decides.
  const sydneyWindow = { ...input(SYDNEY, 'medical'), timezone: SINGAPORE }
  assert.ok(leaveCapWarning(sydneyWindow).includes('also away on 17 Aug 2026.'))
})

// -- what the sums count, and what a Pool is worth against them ---------------
const rows: LeaveDaysRow[] = [
  { type: 'annual', leaveYear: 2026, status: 'approved', days: 3 },
  { type: 'annual', leaveYear: 2026, status: 'pending', days: 2 },
  { type: 'annual', leaveYear: 2026, status: 'rejected', days: 5 },
  { type: 'annual', leaveYear: 2026, status: 'withdrawn', days: 5 },
  { type: 'annual', leaveYear: 2026, status: 'cancelled', days: 5 },
  { type: 'annual', leaveYear: 2026, status: 'revoked', days: 5 },
  { type: 'annual', leaveYear: 2025, status: 'approved', days: 9 },
  { type: 'medical', leaveYear: 2026, status: 'approved', days: 1 },
]
const annual2026 = { type: 'annual', leaveYear: 2026 } as const
{
  // taken = approved only; the four dead statuses never count
  assert.strictEqual(sumLeaveDays(rows, { ...annual2026, statuses: TAKEN_STATUSES }), 3)
  // the submission check also counts pending, so two requests can't overspend
  assert.strictEqual(sumLeaveDays(rows, { ...annual2026, statuses: COMMITTED_STATUSES }), 5)
  // types are separate pools
  assert.strictEqual(
    sumLeaveDays(rows, { type: 'medical', leaveYear: 2026, statuses: COMMITTED_STATUSES }),
    1,
  )
  // years are separate pools — last year's leave does not touch this year's
  assert.strictEqual(
    sumLeaveDays(rows, { type: 'annual', leaveYear: 2025, statuses: TAKEN_STATUSES }),
    9,
  )
  // ...and what a 14-day Pool is worth against them: Taken leaves 11 unused,
  // Committed leaves 9 — Remaining is the second, and the two differ whenever
  // something is awaiting a decision
  const against14 = leavePoolFigures('annual', 14, rows, 2026)
  assert.strictEqual(against14.pool - against14.taken, 11)
  assert.strictEqual(against14.remaining, 9)
  // cancelling gives the days back for free: drop the row, the sum changes
  const afterCancel = rows.map(r =>
    r.status === 'approved' && r.type === 'annual' && r.leaveYear === 2026
      ? { ...r, status: 'cancelled' as const }
      : r,
  )
  assert.strictEqual(sumLeaveDays(afterCancel, { ...annual2026, statuses: TAKEN_STATUSES }), 0)
  assert.strictEqual(leavePoolFigures('annual', 14, afterCancel, 2026).taken, 0)
  // the 2 pending days are all that is still Committed
  assert.strictEqual(leavePoolFigures('annual', 14, afterCancel, 2026).remaining, 12)
  // a Pool lowered below what is Committed shows an honest negative rather than
  // a clamped zero
  assert.strictEqual(leavePoolFigures('annual', 2, rows, 2026).remaining, -3)
}

test('LEV-30 three half-day requests sum to exactly 1.5, with no floating-point drift', () => {
  // three half days, each counted the way a request is
  const halves: LeaveDaysRow[] = (['morning', 'afternoon', 'morning'] as const).map(halfDay => ({
    type: 'annual',
    leaveYear: 2026,
    status: 'approved',
    days: countLeaveDays('2026-08-12', '2026-08-12', halfDay),
  }))
  assert.strictEqual(sumLeaveDays(halves, { ...annual2026, statuses: TAKEN_STATUSES }), 1.5)
  assert.strictEqual(sumLeaveDays(halves, { ...annual2026, statuses: COMMITTED_STATUSES }), 1.5)
  // ...mixed with whole days too, and 14 minus that is still exact
  const mixed: LeaveDaysRow[] = [1, 0.5, 0.5, 0.5, 2].map(days => ({
    type: 'annual',
    leaveYear: 2026,
    status: 'approved',
    days,
  }))
  assert.strictEqual(sumLeaveDays(mixed, { ...annual2026, statuses: TAKEN_STATUSES }), 4.5)
  assert.strictEqual(leavePoolFigures('annual', 14, mixed, 2026).remaining, 9.5)
})

// -- the figures an instructor is shown: Remaining is Pool minus COMMITTED -----
{
  // 14-day Pool, 3 approved and 2 pending: Remaining is 9, not 14. It has to
  // agree with checkLeaveSubmission, which refuses anything over 9.
  assert.deepStrictEqual(leavePoolFigures('annual', 14, rows, 2026), {
    type: 'annual',
    pool: 14,
    taken: 3,
    pending: 2,
    remaining: 9,
  })
  // Taken stays approved-only — it is not the same number as 14 − remaining
  assert.strictEqual(leavePoolFigures('annual', 14, rows, 2026).taken, 3)

  // the four dead statuses (20 days of them in `rows`) count towards neither
  const alive: LeaveDaysRow[] = rows.filter(
    r => r.status === 'approved' || r.status === 'pending',
  )
  assert.deepStrictEqual(leavePoolFigures('annual', 14, alive, 2026), leavePoolFigures('annual', 14, rows, 2026))
  for (const status of ['rejected', 'withdrawn', 'cancelled', 'revoked'] as const) {
    const dead: LeaveDaysRow[] = [{ type: 'annual', leaveYear: 2026, status, days: 5 }]
    assert.deepStrictEqual(leavePoolFigures('annual', 14, dead, 2026), {
      type: 'annual',
      pool: 14,
      taken: 0,
      pending: 0,
      remaining: 14,
    })
  }

  // types are separate Pools — annual's 5 committed days do not touch medical
  assert.deepStrictEqual(leavePoolFigures('medical', 14, rows, 2026), {
    type: 'medical',
    pool: 14,
    taken: 1,
    pending: 0,
    remaining: 13,
  })
  // and so are Leave Years
  assert.deepStrictEqual(leavePoolFigures('annual', 14, rows, 2025), {
    type: 'annual',
    pool: 14,
    taken: 9,
    pending: 0,
    remaining: 5,
  })

  // a Pool below what is already Committed reports the negative rather than
  // clamping at zero — hiding it would be a lie
  assert.strictEqual(leavePoolFigures('annual', 4, rows, 2026).remaining, -1)
  assert.strictEqual(leavePoolFigures('annual', 0, rows, 2026).remaining, -5)

  // halves sum exactly: three approved half days are 1.5, not 1.4999999999
  const halves: LeaveDaysRow[] = [
    ...[0.5, 0.5, 0.5].map(days => ({ type: 'annual' as const, leaveYear: 2026, status: 'approved' as const, days })),
    { type: 'annual', leaveYear: 2026, status: 'pending', days: 0.5 },
  ]
  assert.deepStrictEqual(leavePoolFigures('annual', 14, halves, 2026), {
    type: 'annual',
    pool: 14,
    taken: 1.5,
    pending: 0.5,
    remaining: 12,
  })
}

// -- the Pool: Assigned plus Carried -------------------------------------------
{
  // carried 0 is every Pool in the system today — the Pool IS the Assigned Days
  assert.strictEqual(poolDays(14, 0), 14)
  assert.strictEqual(poolDays(0, 0), 0)
  // with days carried in, they add
  assert.strictEqual(poolDays(14, 3), 17)
  // halves survive exactly, in either operand — a back-solved Pool can hold one
  assert.strictEqual(poolDays(14, 0.5), 14.5)
  assert.strictEqual(poolDays(10.5, 3.5), 14)
  assert.strictEqual(poolDays(0.5, 0.5), 1)
  // and what it composes is what the figures are drawn from
  assert.strictEqual(leavePoolFigures('annual', poolDays(14, 0), rows, 2026).remaining, 9)
  assert.strictEqual(leavePoolFigures('annual', poolDays(14, 3), rows, 2026).remaining, 12)
}

// -- Carried Days: what last year's Remaining is worth this year ---------------
{
  // the cap is the ceiling, and it is the only thing between the previous
  // Remaining and this year's Pool
  assert.strictEqual(carriedDays('annual', 14, 14), 14, 'exactly at the cap carries whole')
  assert.strictEqual(carriedDays('annual', 13, 14), 13, 'one below the cap carries itself')
  assert.strictEqual(carriedDays('annual', 15, 14), 14, 'one above the cap carries the cap')
  assert.strictEqual(carriedDays('annual', 100, 14), 14)

  // an untouched year carries nothing, and neither does a year spent exactly out
  assert.strictEqual(carriedDays('annual', 0, 14), 0)

  // a Pool lowered below what was Committed leaves a negative Remaining. It is
  // shown negative (leavePoolFigures does not clamp) but it must NOT carry a
  // debt into the next year — the instructor starts the year whole.
  assert.strictEqual(carriedDays('annual', -1, 14), 0)
  assert.strictEqual(carriedDays('annual', -20, 14), 0)
  assert.strictEqual(carriedDays('annual', -0.5, 14), 0)

  // medical never carries. It is a property of this function, so no call site
  // can forget the branch — cap and previous Remaining are both irrelevant.
  assert.strictEqual(carriedDays('medical', 14, 14), 0)
  assert.strictEqual(carriedDays('medical', 3.5, 100), 0)
  assert.strictEqual(carriedDays('medical', -5, 0), 0)

  // halves carry as halves: 3.5 is 3.5, neither rounded down to 3 nor up to 4
  assert.strictEqual(carriedDays('annual', 3.5, 14), 3.5)
  assert.strictEqual(carriedDays('annual', 0.5, 14), 0.5)
  assert.strictEqual(carriedDays('annual', 14.5, 14), 14)

  // a cap of 0 turns carry-over off studio-wide
  assert.strictEqual(carriedDays('annual', 14, 0), 0)
  assert.strictEqual(carriedDays('annual', 0.5, 0), 0)

  // and what carries is what the next year's Pool is composed from
  assert.strictEqual(poolDays(14, carriedDays('annual', 3.5, 14)), 17.5)
  assert.strictEqual(poolDays(14, carriedDays('medical', 3.5, 14)), 14)
  // last year's Remaining comes from last year's figures, unclamped on the way in
  const previous = leavePoolFigures('annual', 14, rows, 2025).remaining
  assert.strictEqual(previous, 5)
  assert.strictEqual(poolDays(14, carriedDays('annual', previous, 14)), 19)
}

// -- the admin's adjustment: back-solving a Pool from a desired Remaining ------
{
  // nothing committed: the Pool IS the Remaining being asked for
  assert.strictEqual(poolForRemaining(14, 0), 14)
  assert.strictEqual(poolForRemaining(0, 0), 0)
  // whole days already committed push the Pool up by exactly what was spent
  assert.strictEqual(poolForRemaining(9, 5), 14)
  assert.strictEqual(poolForRemaining(1, 20), 21)
  // half days survive — 3.5 taken and 9 wanted is a Pool of 12.5, not 12 or 13
  assert.strictEqual(poolForRemaining(9, 3.5), 12.5)
  assert.strictEqual(poolForRemaining(0.5, 0.5), 1)
  assert.strictEqual(poolForRemaining(3.5, 3.5), 7)
  // three half days summed in halves is exactly 1.5, not 1.4999999999999998
  assert.strictEqual(poolForRemaining(0, 0.5 + 0.5 + 0.5), 1.5)

  // pending counts as much as approved: Committed is both, so a Pool solved
  // against 3 approved + 2 pending is solved against 5
  const committed = sumLeaveDays(rows, { ...annual2026, statuses: COMMITTED_STATUSES })
  assert.strictEqual(committed, 5)
  assert.strictEqual(poolForRemaining(9, committed), 14)

  // THE round trip: what the admin typed is what the instructor then sees.
  for (const wanted of [0, 1, 7.5, 9, 12, 20]) {
    assert.strictEqual(
      leavePoolFigures('annual', poolForRemaining(wanted, committed), rows, 2026).remaining,
      wanted,
      `a Pool back-solved for ${wanted} must yield exactly ${wanted}`,
    )
  }
  // ...including with halves on both sides, and with medical's separate rows
  const halves: LeaveDaysRow[] = [
    { type: 'annual', leaveYear: 2026, status: 'approved', days: 0.5 },
    { type: 'annual', leaveYear: 2026, status: 'approved', days: 3 },
    { type: 'annual', leaveYear: 2026, status: 'pending', days: 0.5 },
    { type: 'medical', leaveYear: 2026, status: 'approved', days: 2 },
  ]
  const halfCommitted = sumLeaveDays(halves, { ...annual2026, statuses: COMMITTED_STATUSES })
  assert.strictEqual(halfCommitted, 4)
  assert.strictEqual(
    leavePoolFigures('annual', poolForRemaining(9.5, halfCommitted), halves, 2026).remaining,
    9.5,
  )
  const medicalCommitted = sumLeaveDays(halves, {
    type: 'medical',
    leaveYear: 2026,
    statuses: COMMITTED_STATUSES,
  })
  assert.strictEqual(
    leavePoolFigures('medical', poolForRemaining(3.5, medicalCommitted), halves, 2026).remaining,
    3.5,
  )
}

// -- the admin's adjustment: what may be asked for ----------------------------
{
  // the ceiling is ASSIGNED DAYS PLUS CARRIED DAYS, not the stored Pool.
  // Granting more than that is a separate, deliberate act.
  const ceiling = poolDays(14, 0)
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 10, ceiling), { ok: true })
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 14, ceiling), { ok: true }, 'at the ceiling is allowed')
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 0, ceiling), { ok: true }, 'zero is allowed')
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 12.5, poolDays(12.5, 0)), { ok: true })
  // days carried in raise it, because they are part of what was agreed
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 17, poolDays(14, 3)), { ok: true })

  const over = checkRemainingAdjustment('annual', 14.5, ceiling)
  assert.strictEqual(over.ok, false)
  assert.strictEqual(over.ok === false && over.code, 'remaining_above_pool')
  // the refusal names the ceiling — an admin who overshoots is told the number
  assert.match(over.ok === false ? over.message : '', /14/)
  assert.match(over.ok === false ? over.message : '', /annual/)

  const under = checkRemainingAdjustment('medical', -0.5, ceiling)
  assert.strictEqual(under.ok, false)
  assert.strictEqual(under.ok === false && under.code, 'remaining_below_zero')
  assert.match(under.ok === false ? under.message : '', /medical/)

  // a ceiling of 0 admits exactly one figure
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 0, 0), { ok: true })
  assert.strictEqual(checkRemainingAdjustment('annual', 0.5, 0).ok, false)
}

// -- the adjustment is NOT a one-way ratchet ----------------------------------
{
  // 14 Assigned, nothing carried, nothing Committed. An admin typos 5.
  const ceiling = poolDays(14, 0)
  assert.deepStrictEqual(checkRemainingAdjustment('annual', 5, ceiling), { ok: true })
  // that back-solved the stored Pool down to 5 ...
  assert.strictEqual(poolForRemaining(5, 0), 5)
  // ... and putting the original figure back must still be allowed. Bounded
  // against the stored Pool it would not be, and the typo would stand until
  // 1 January (spec user story 27).
  assert.deepStrictEqual(
    checkRemainingAdjustment('annual', 14, ceiling),
    { ok: true },
    'restoring a mistyped figure is a correction, not a grant',
  )

  // the other direction is unchanged: above Assigned + Carried is still refused
  assert.strictEqual(checkRemainingAdjustment('annual', 14.5, ceiling).ok, false)
  assert.strictEqual(checkRemainingAdjustment('annual', 18, poolDays(14, 3)).ok, false)

  // and a Pool a previous adjustment RAISED does not raise the ceiling with it:
  // 14 Remaining against 5 days Committed back-solves to a Pool of 19, but 19
  // was never Assigned + Carried, so the next adjustment is still capped at 14.
  const committedFive = sumLeaveDays(rows, { ...annual2026, statuses: COMMITTED_STATUSES })
  assert.strictEqual(committedFive, 5)
  assert.strictEqual(poolForRemaining(14, committedFive), 19)
  assert.strictEqual(checkRemainingAdjustment('annual', 19, ceiling).ok, false)
  assert.strictEqual(checkRemainingAdjustment('annual', 15, ceiling).ok, false)
}

// -- days given back to a Leave Year that is over ------------------------------
{
  assert.strictEqual(carriedBack('annual', 4, 1, 6), 1, 'below the cap, all of it')
  assert.strictEqual(carriedBack('annual', 3, 0.5, 6), 0.5)
  assert.strictEqual(carriedBack('annual', 7, 3, 6), 2, 'only up to the cap')
  assert.strictEqual(carriedBack('annual', 20, 1, 6), 0, 'already carrying the cap')
  assert.strictEqual(carriedBack('annual', 1, 3, 6), 1, 'out of the negative first')
  assert.strictEqual(carriedBack('annual', -1, 3, 6), 0)
  assert.strictEqual(carriedBack('medical', 4, 1, 6), 0)
  assert.strictEqual(carriedBack('study', 4, 1, 6), 0)
}

// -- submission: what is left of the Pool -------------------------------------
const base = { today: '2026-08-10', pool: 14, committedDays: 0 } as const

test('LEV-157 a request for next year over its Pool is refused naming that year, not this one', () => {
  const over = checkLeaveSubmission({ ...base, type: 'annual', startDate: '2027-01-04', endDate: '2027-01-18' })
  assert.match(over.ok === false ? over.message : '', /annual Pool for 2027 is 14 days, with 14 remaining/)
})
{
  const over = checkLeaveSubmission({
    ...base,
    type: 'annual',
    startDate: '2026-08-20',
    endDate: '2026-08-24',
    committedDays: 12,
  })
  assert.strictEqual(over.ok, false)
  assert.strictEqual(over.ok === false && over.code, 'insufficient_leave_balance')
  // the refusal has to name the Pool and what remains of it, or the instructor
  // can't fix it — and it says so in the glossary's terms, not "your allowance"
  assert.match(over.ok === false ? over.message : '', /5 days/)
  assert.match(over.ok === false ? over.message : '', /annual Pool this year is 14 days/)
  assert.match(over.ok === false ? over.message : '', /2 remaining/)
  assert.doesNotMatch(over.ok === false ? over.message : '', /allowance/i)

  // exactly at the Remaining is allowed
  const exact = checkLeaveSubmission({
    ...base,
    type: 'annual',
    startDate: '2026-08-20',
    endDate: '2026-08-21',
    committedDays: 12,
  })
  assert.deepStrictEqual(exact, { ok: true, days: 2, leaveYear: 2026 })

  // one day past it is not
  assert.strictEqual(
    checkLeaveSubmission({
      ...base,
      type: 'annual',
      startDate: '2026-08-20',
      endDate: '2026-08-22',
      committedDays: 12,
    }).ok,
    false,
  )

  // medical draws on its own Pool — a spent annual Pool does not block it
  const medical = checkLeaveSubmission({
    ...base,
    type: 'medical',
    startDate: '2026-08-11',
    endDate: '2026-08-11',
    committedDays: 0,
  })
  assert.strictEqual(medical.ok, true)
}

// -- submission: the dates ----------------------------------------------------
{
  const startsToday = checkLeaveSubmission({
    ...base,
    type: 'annual',
    startDate: '2026-08-10',
    endDate: '2026-08-10',
  })
  assert.strictEqual(startsToday.ok === false && startsToday.code, 'leave_must_start_in_future')

  const yesterday = checkLeaveSubmission({
    ...base,
    type: 'annual',
    startDate: '2026-08-09',
    endDate: '2026-08-09',
  })
  assert.strictEqual(yesterday.ok === false && yesterday.code, 'leave_must_start_in_future')

  // tomorrow is fine
  assert.strictEqual(
    checkLeaveSubmission({ ...base, type: 'annual', startDate: '2026-08-11', endDate: '2026-08-11' }).ok,
    true,
  )

  // medical may reach back exactly seven days...
  assert.strictEqual(MEDICAL_BACKDATE_DAYS, 7)
  assert.strictEqual(
    checkLeaveSubmission({ ...base, type: 'medical', startDate: '2026-08-03', endDate: '2026-08-03' }).ok,
    true,
  )
  // ...and no further
  const tooFar = checkLeaveSubmission({
    ...base,
    type: 'medical',
    startDate: '2026-08-02',
    endDate: '2026-08-02',
  })
  assert.strictEqual(tooFar.ok === false && tooFar.code, 'medical_leave_backdated_too_far')
  // medical today, and medical in the future, are both fine
  assert.strictEqual(
    checkLeaveSubmission({ ...base, type: 'medical', startDate: '2026-08-10', endDate: '2026-08-10' }).ok,
    true,
  )
  assert.strictEqual(
    checkLeaveSubmission({ ...base, type: 'medical', startDate: '2026-09-01', endDate: '2026-09-01' }).ok,
    true,
  )

  // an end before the start is refused as a range, not as a Pool problem
  const backwards = checkLeaveSubmission({
    ...base,
    type: 'annual',
    startDate: '2026-08-20',
    endDate: '2026-08-18',
  })
  assert.strictEqual(backwards.ok === false && backwards.code, 'invalid_date_range')
}

// -- submission: half days ----------------------------------------------------
{
  // a single date marked morning or afternoon costs half a day
  for (const halfDay of ['morning', 'afternoon'] as const) {
    assert.deepStrictEqual(
      checkLeaveSubmission({
        ...base,
        type: 'annual',
        startDate: '2026-08-20',
        endDate: '2026-08-20',
        halfDay,
      }),
      { ok: true, days: 0.5, leaveYear: 2026 },
    )
  }

  // a range is full days only — the marker is refused, not quietly ignored
  const range = checkLeaveSubmission({
    ...base,
    type: 'annual',
    startDate: '2026-08-20',
    endDate: '2026-08-21',
    halfDay: 'morning',
  })
  assert.strictEqual(range.ok === false && range.code, 'half_day_requires_single_date')
  assert.match(range.ok === false ? range.message : '', /single date/)
  // and the same range without the marker is simply two days
  assert.deepStrictEqual(
    checkLeaveSubmission({ ...base, type: 'annual', startDate: '2026-08-20', endDate: '2026-08-21' }),
    { ok: true, days: 2, leaveYear: 2026 },
  )

  // half a day left is enough for a half day, and not enough for a whole one
  const halfLeft = { ...base, type: 'annual', startDate: '2026-08-20', endDate: '2026-08-20' } as const
  assert.strictEqual(checkLeaveSubmission({ ...halfLeft, committedDays: 13.5, halfDay: 'afternoon' }).ok, true)
  const wholeDay = checkLeaveSubmission({ ...halfLeft, committedDays: 13.5 })
  assert.strictEqual(wholeDay.ok === false && wholeDay.code, 'insufficient_leave_balance')
  assert.match(wholeDay.ok === false ? wholeDay.message : '', /0\.5 remaining/)
  // and a half day with nothing left is still refused
  assert.strictEqual(checkLeaveSubmission({ ...halfLeft, committedDays: 14, halfDay: 'morning' }).ok, false)

  // the other rules still apply to a half day — annual can't start today
  assert.strictEqual(
    checkLeaveSubmission({ ...base, type: 'annual', startDate: base.today, endDate: base.today, halfDay: 'morning' })
      .ok,
    false,
  )
}

// -- study leave: the third type ----------------------------------------------
{
  // it may not reach back: the medical backdate window is medical's alone
  const backdated = checkLeaveSubmission({
    ...base,
    type: 'study',
    startDate: '2026-08-09',
    endDate: '2026-08-09',
  })
  assert.strictEqual(backdated.ok === false && backdated.code, 'leave_must_start_in_future')
  assert.match(backdated.ok === false ? backdated.message : '', /Study leave must start after today/)

  // nor start today — and there is deliberately no minimum notice beyond that,
  // so tomorrow is fine
  assert.strictEqual(
    checkLeaveSubmission({ ...base, type: 'study', startDate: base.today, endDate: base.today }).ok,
    false,
  )
  assert.deepStrictEqual(
    checkLeaveSubmission({ ...base, type: 'study', startDate: '2026-08-11', endDate: '2026-08-11' }),
    { ok: true, days: 1, leaveYear: 2026 },
  )

  // half days are permitted, exactly as they are for annual — a morning exam
  assert.deepStrictEqual(
    checkLeaveSubmission({
      ...base,
      type: 'study',
      startDate: '2026-08-20',
      endDate: '2026-08-20',
      halfDay: 'morning',
      pool: 7,
    }),
    { ok: true, days: 0.5, leaveYear: 2026 },
  )

  // and 7 days is the whole of it: the Pool is its own, not annual's
  const overSeven = checkLeaveSubmission({
    ...base,
    type: 'study',
    startDate: '2026-08-20',
    endDate: '2026-08-27',
    pool: 7,
  })
  assert.strictEqual(overSeven.ok === false && overSeven.code, 'insufficient_leave_balance')

  // study never carries: unused days die at the year boundary, whatever the cap
  assert.strictEqual(carriedDays('study', 7, 14), 0)
  assert.strictEqual(carriedDays('study', 3.5, 100), 0)
  assert.strictEqual(carriedDays('study', -2, 0), 0)
  // so next year's Pool is the Assigned figure and nothing more
  assert.strictEqual(poolDays(7, carriedDays('study', 7, 14)), 7)
}

// -- clashes: only what ends in the future blocks -----------------------------
{
  const now = new Date('2026-08-10T04:00:00.000Z') // noon SGT
  const finished = { id: 'past', ends_at: '2026-08-10T03:00:00.000Z' }
  const running = { id: 'now', ends_at: '2026-08-10T05:00:00.000Z' }
  const later = { id: 'future', ends_at: '2026-09-01T03:00:00.000Z' }
  assert.deepStrictEqual(
    futureConflicts([finished, running, later], now).map(c => c.id),
    ['now', 'future'],
    'a class that already finished never blocks leave',
  )
  assert.deepStrictEqual(futureConflicts([finished], now), [], 'backdated medical leave stays filable')
  assert.deepStrictEqual(futureConflicts([], now), [])
}

// -- withdraw and cancel ------------------------------------------------------
{
  const today = '2026-08-10'
  assert.deepStrictEqual(checkOwnLeaveTransition('withdraw', { status: 'pending', startDate: '2026-08-20' }, today), {
    ok: true,
    status: 'withdrawn',
  })
  // an approved request is cancelled, not withdrawn
  assert.strictEqual(
    checkOwnLeaveTransition('withdraw', { status: 'approved', startDate: '2026-08-20' }, today).ok,
    false,
  )
  assert.deepStrictEqual(checkOwnLeaveTransition('cancel', { status: 'approved', startDate: '2026-08-20' }, today), {
    ok: true,
    status: 'cancelled',
  })
  // approved leave that starts today has started
  const started = checkOwnLeaveTransition('cancel', { status: 'approved', startDate: today }, today)
  assert.strictEqual(started.ok === false && started.code, 'leave_already_started')
  // and nothing can be done twice
  assert.strictEqual(
    checkOwnLeaveTransition('cancel', { status: 'cancelled', startDate: '2026-08-20' }, today).ok,
    false,
  )
  assert.strictEqual(
    checkOwnLeaveTransition('withdraw', { status: 'withdrawn', startDate: '2026-08-20' }, today).ok,
    false,
  )
}

// -- approve and reject: only a request still awaiting a decision -------------
{
  const today = '2026-08-10'
  const pending = { status: 'pending' as const, startDate: '2026-08-20' }

  assert.deepStrictEqual(checkAdminLeaveDecision('approve', pending, today), {
    ok: true,
    status: 'approved',
  })
  assert.deepStrictEqual(checkAdminLeaveDecision('reject', pending, today), {
    ok: true,
    status: 'rejected',
  })

  // a request that starts today, or started last week, is still decidable —
  // backdated medical leave is filed after the fact and must be approvable
  assert.strictEqual(
    checkAdminLeaveDecision('approve', { status: 'pending', startDate: today }, today).ok,
    true,
  )
  assert.strictEqual(
    checkAdminLeaveDecision('approve', { status: 'pending', startDate: '2026-08-04' }, today).ok,
    true,
  )

  // nothing already settled can be decided again
  for (const status of ['approved', 'rejected', 'withdrawn', 'cancelled', 'revoked'] as const) {
    for (const action of ['approve', 'reject'] as const) {
      const res = checkAdminLeaveDecision(action, { status, startDate: '2026-08-20' }, today)
      assert.strictEqual(res.ok, false, `${action} must refuse a ${status} request`)
      assert.strictEqual(res.ok === false && res.code, 'leave_not_pending')
    }
  }
  // the refusal says what state it is actually in, so the admin isn't guessing
  const settled = checkAdminLeaveDecision('reject', { status: 'withdrawn', startDate: '2026-08-20' }, today)
  assert.match(settled.ok === false ? settled.message : '', /already withdrawn/)
  assert.match(settled.ok === false ? settled.message : '', /rejected/)
}

// -- revoke: approved leave only, and only before it starts -------------------
{
  const today = '2026-08-10'
  assert.deepStrictEqual(
    checkAdminLeaveDecision('revoke', { status: 'approved', startDate: '2026-08-11' }, today),
    { ok: true, status: 'revoked' },
    'approved leave starting tomorrow can be revoked',
  )

  // leave starting today has started — nothing in the past is editable
  const startsToday = checkAdminLeaveDecision('revoke', { status: 'approved', startDate: today }, today)
  assert.strictEqual(startsToday.ok === false && startsToday.code, 'leave_already_started')

  // ...and neither is leave that is already over
  const past = checkAdminLeaveDecision('revoke', { status: 'approved', startDate: '2026-07-01' }, today)
  assert.strictEqual(past.ok === false && past.code, 'leave_already_started')

  // only APPROVED leave is revocable — a pending request is rejected, not revoked
  for (const status of ['pending', 'rejected', 'withdrawn', 'cancelled', 'revoked'] as const) {
    const res = checkAdminLeaveDecision('revoke', { status, startDate: '2026-08-20' }, today)
    assert.strictEqual(res.ok, false, `revoke must refuse a ${status} request`)
    assert.strictEqual(res.ok === false && res.code, 'leave_not_approved')
  }
}

// -- a revoked or rejected request stops counting, with no bookkeeping --------
{
  const approved: LeaveDaysRow[] = [
    { type: 'annual', leaveYear: 2026, status: 'approved', days: 4 },
    { type: 'annual', leaveYear: 2026, status: 'approved', days: 2 },
  ]
  assert.strictEqual(leavePoolFigures('annual', 14, approved, 2026).taken, 6)
  assert.strictEqual(leavePoolFigures('annual', 14, approved, 2026).remaining, 8)
  // flip one to the status the admin's decision writes — the days come back
  const afterRevoke = approved.map((r, i) => (i === 0 ? { ...r, status: 'revoked' as const } : r))
  assert.strictEqual(leavePoolFigures('annual', 14, afterRevoke, 2026).taken, 2)
  assert.strictEqual(leavePoolFigures('annual', 14, afterRevoke, 2026).remaining, 12)
  // a rejected request never counted against the submission check either
  const pending: LeaveDaysRow[] = [{ type: 'annual', leaveYear: 2026, status: 'pending', days: 4 }]
  assert.strictEqual(leavePoolFigures('annual', 14, pending, 2026).remaining, 10)
  assert.strictEqual(
    leavePoolFigures(
      'annual',
      14,
      pending.map(r => ({ ...r, status: 'rejected' as const })),
      2026,
    ).remaining,
    14,
  )
}

// -- Leave Conflicts and the Leave Cap: a peak across instants, not a headcount
{
  // Mon 17 Aug 2026, Tue 18, Wed 19.
  const MON = '2026-08-17'
  const TUE = '2026-08-18'
  const WED = '2026-08-19'
  // A peer's id is their name here: the rules treat it as an opaque string, and
  // it is what a declared conflict names them by.
  const peer = (
    instructorName: string,
    from: string,
    to: string,
    o: { type?: LeaveType; halfDay?: 'morning' | 'afternoon' } = {},
  ): LeaveCapPeer => ({
    instructorId: instructorName,
    instructorName,
    type: o.type ?? 'annual',
    ...leaveWindow(from, to, o.halfDay ?? 'none'),
  })
  const ask = (
    type: LeaveType,
    from: string,
    to: string,
    peers: LeaveCapPeer[],
    o: { conflictsWith?: string[]; studyCap?: number; halfDay?: 'morning' | 'afternoon' } = {},
  ) =>
    checkLeaveCaps({
      type,
      conflictPartnerIds: o.conflictsWith ?? [],
      window: leaveWindow(from, to, o.halfDay ?? 'none'),
      timezone: SINGAPORE,
      peers,
      studyCap: o.studyCap ?? 1,
    })

  // THE canonical case. Study cap 2. Alice is away Monday, Cara is away
  // Wednesday, Bob asks for Monday–Wednesday. Two people overlap his request, so
  // a headcount refuses him — but at no instant are more than two away.
  const aliceAndCara = [
    peer('Alice', MON, MON, { type: 'study' }),
    peer('Cara', WED, WED, { type: 'study' }),
  ]
  assert.deepStrictEqual(ask('study', MON, WED, aliceAndCara, { studyCap: 2 }), { ok: true })
  // the peak itself: one peer away at a time, on their own day
  assert.strictEqual(peakLeaveAway(leaveWindow(MON, WED), aliceAndCara).away.length, 1)
  // ...and a third person away on the Monday DOES make it three at one instant
  const alsoMonday = [...aliceAndCara, peer('Dan', MON, TUE, { type: 'study' })]
  assert.strictEqual(peakLeaveAway(leaveWindow(MON, WED), alsoMonday).away.length, 2)
  // The leave CALENDAR's flag (§17, listLeaveCalendar): a colleague whose leave
  // began before the window opened and is still running inside it is counted on
  // the days in view, and the entry is measured over its own window CLIPPED to
  // the calendar window — a peak outside [from, to] is off an incomplete count.
  const startedEarlier = peer('Erin', '2026-08-10', TUE)
  const view = leaveWindow(MON, WED)
  // The calendar's own clip, not a copy of it — so this fails if it changes.
  const clipped = (from: string, to: string) => clipWindow(leaveWindow(from, to), view)
  // The entry being measured is away Tuesday only; Erin's run started a week
  // before the window opened and is still going, so she counts on the Tuesday.
  assert.strictEqual(peakLeaveAway(clipped(TUE, TUE), [startedEarlier]).away.length, 1)
  // ...and the day the calendar is NOT showing does not drag the peak up.
  assert.strictEqual(peakLeaveAway(clipped('2026-08-10', MON), [peer('Gus', '2026-08-10', '2026-08-10')]).away.length, 0)

  const refused = ask('study', MON, WED, alsoMonday, { studyCap: 2 })
  assert.strictEqual(refused.ok, false)
  if (!refused.ok) {
    assert.strictEqual(refused.code, 'leave_cap_reached')
    // THE study-cap sentence, verbatim. It names the cap and the day and NOBODY:
    // the study cap is the only headcount rule left, so naming the colleagues
    // would say they are on study leave — the one detail the leave calendar
    // redacts from an instructor.
    assert.strictEqual(
      refused.message,
      'The most instructors who can be on study leave at once is already reached on 17 Aug 2026.',
    )
    for (const name of [/Alice/, /Dan/, /Cara/]) assert.doesNotMatch(refused.message, name)
  }

  // -- the Leave Conflict --------------------------------------------------
  // A declared pair overlapping on a full day is refused, and THE conflict
  // sentence, verbatim: it names the partner and the date, and says the reason
  // is the pair rather than a headcount.
  const clash = ask('annual', TUE, TUE, [peer('Instructor Two', TUE, TUE)], {
    conflictsWith: ['Instructor Two'],
  })
  assert.strictEqual(clash.ok, false)
  if (!clash.ok) {
    assert.strictEqual(clash.code, 'leave_conflict')
    assert.strictEqual(
      clash.message,
      'Instructor Two is already on leave on 18 Aug 2026. ' +
        'You and Instructor Two cannot be away at the same time.',
    )
    // and it never reveals what kind of leave the partner is on
    for (const leak of [/annual/i, /medical/i, /study/i, /cap/i]) {
      assert.doesNotMatch(clash.message, leak)
    }
  }

  // a pair is symmetric: declared either way round, each side refuses the other
  // with the same sentence about the other
  const forward = ask('annual', TUE, TUE, [peer('Bob', TUE, TUE)], { conflictsWith: ['Bob'] })
  const backward = ask('annual', TUE, TUE, [peer('Alice', TUE, TUE)], { conflictsWith: ['Alice'] })
  assert.strictEqual(forward.ok, false)
  assert.strictEqual(backward.ok, false)
  if (!forward.ok && !backward.ok) {
    assert.strictEqual(forward.message.replace(/Bob/g, 'X'), backward.message.replace(/Alice/g, 'X'))
  }

  // the same half day is a collision...
  assert.strictEqual(
    ask('annual', TUE, TUE, [peer('Bob', TUE, TUE, { halfDay: 'morning' })], {
      conflictsWith: ['Bob'],
      halfDay: 'morning',
    }).ok,
    false,
  )
  // ...opposite halves on one date are not — morning and afternoon are never the
  // same instant, so the pair is never away together
  assert.deepStrictEqual(
    ask('annual', TUE, TUE, [peer('Bob', TUE, TUE, { halfDay: 'morning' })], {
      conflictsWith: ['Bob'],
      halfDay: 'afternoon',
    }),
    { ok: true },
  )
  // ...and a whole day covers both halves
  assert.strictEqual(
    ask('annual', TUE, TUE, [peer('Bob', TUE, TUE)], {
      conflictsWith: ['Bob'],
      halfDay: 'afternoon',
    }).ok,
    false,
  )

  // a colleague who is not a declared partner never refuses, whatever their type
  for (const type of ['annual', 'medical', 'study'] as const) {
    assert.deepStrictEqual(
      ask('annual', MON, WED, [peer('Cara', MON, WED, { type })], { conflictsWith: ['Bob'] }),
      { ok: true },
      `${type} leave from a non-partner refuses nothing`,
    )
  }
  // an instructor with no declared conflicts at all is unaffected entirely
  assert.deepStrictEqual(ask('annual', MON, WED, [peer('Alice', MON, WED)]), { ok: true })
  // ...and a partner's leave of ANY type does refuse, because a pair is about
  // people, not about why they are away
  for (const type of ['annual', 'medical', 'study'] as const) {
    assert.strictEqual(
      ask('annual', TUE, TUE, [peer('Bob', TUE, TUE, { type })], { conflictsWith: ['Bob'] }).ok,
      false,
      `a partner on ${type} leave refuses`,
    )
  }
  // only the days they actually overlap
  assert.deepStrictEqual(ask('annual', MON, MON, [peer('Bob', WED, WED)], { conflictsWith: ['Bob'] }), {
    ok: true,
  })

  // medical is NEVER refused, by either rule, however full the day is
  assert.deepStrictEqual(
    ask('medical', MON, WED, [peer('Bob', MON, WED), peer('Dan', MON, WED)], {
      conflictsWith: ['Bob', 'Dan'],
    }),
    { ok: true },
  )

  // -- the Study Leave cap, exactly as before ------------------------------
  // it counts STUDY only: a colleague's holiday does not block a course
  assert.deepStrictEqual(
    ask('study', MON, WED, [peer('Alice', MON, WED, { type: 'annual' })]),
    { ok: true },
  )
  // but another instructor's study leave does
  assert.strictEqual(
    ask('study', MON, MON, [peer('Alice', MON, MON, { type: 'study' })]).ok,
    false,
  )
  // a study request from someone with a declared partner must clear BOTH — the
  // study cap is clear here, and the partner's annual leave still refuses it
  const both = ask('study', MON, MON, [peer('Bob', MON, MON, { type: 'annual' })], {
    conflictsWith: ['Bob'],
  })
  assert.strictEqual(both.ok, false)
  if (!both.ok) assert.strictEqual(both.code, 'leave_conflict')
  // and the other way round: no partner is away, the studio-wide study cap is not
  const capped = ask('study', MON, MON, [peer('Alice', MON, MON, { type: 'study' })], {
    conflictsWith: ['Bob'],
  })
  assert.strictEqual(capped.ok, false)
  if (!capped.ok) assert.strictEqual(capped.code, 'leave_cap_reached')
  // with both clear it passes
  assert.deepStrictEqual(
    ask('study', MON, MON, [peer('Bob', WED, WED, { type: 'study' })], { conflictsWith: ['Bob'] }),
    { ok: true },
  )

  // nobody away at all is always fine, whatever the type
  for (const type of ['annual', 'medical', 'study'] as const) {
    assert.deepStrictEqual(ask(type, MON, WED, [], { conflictsWith: ['Bob'] }), { ok: true })
  }
}

// -- the Supporting Document rule ---------------------------------------------
{
  const ok = (contentType: string, size = 1024) =>
    checkSupportingDocument({ leaveType: 'medical', contentType, size })

  // the three allowed types, and the extension each is stored as
  assert.deepStrictEqual(ok('image/jpeg'), { ok: true, extension: 'jpg' })
  assert.deepStrictEqual(ok('image/png'), { ok: true, extension: 'png' })
  assert.deepStrictEqual(ok('application/pdf'), { ok: true, extension: 'pdf' })
  // a parameterised / uppercased content type is still the same type
  assert.deepStrictEqual(ok('IMAGE/PNG; charset=binary'), { ok: true, extension: 'png' })

  // anything else is refused, whatever it calls itself
  for (const type of ['image/gif', 'text/html', 'image/svg+xml', 'application/zip', '']) {
    const res = ok(type)
    assert.strictEqual(res.ok, false, `${type} must be refused`)
    if (!res.ok) assert.strictEqual(res.code, 'document_type_not_allowed')
  }

  // a study request takes one too — a course confirmation is the whole point of
  // the rename, and the rule accepts it on exactly the two types with a reason
  assert.deepStrictEqual(
    checkSupportingDocument({ leaveType: 'study', contentType: 'application/pdf', size: 10 }),
    { ok: true, extension: 'pdf' },
  )
  assert.deepStrictEqual(
    checkSupportingDocument({ leaveType: 'medical', contentType: 'image/jpeg', size: 10 }),
    { ok: true, extension: 'jpg' },
  )

  // annual leave has nothing to evidence — the type gate is in the rule, not the UI
  const annual = checkSupportingDocument({
    leaveType: 'annual',
    contentType: 'application/pdf',
    size: 10,
  })
  assert.strictEqual(annual.ok, false)
  if (!annual.ok) {
    assert.strictEqual(annual.code, 'document_not_allowed_on_annual_leave')
    // the refusal carries the new name, not the old one
    assert.match(annual.message, /Supporting Document/)
    assert.doesNotMatch(annual.message, /certificate/i)
  }

  // 5MB exactly is fine; one byte more is not
  assert.strictEqual(SUPPORTING_DOCUMENT_MAX_BYTES, 5 * 1024 * 1024)
  assert.strictEqual(ok('image/jpeg', SUPPORTING_DOCUMENT_MAX_BYTES).ok, true)
  const tooBig = ok('image/jpeg', SUPPORTING_DOCUMENT_MAX_BYTES + 1)
  assert.strictEqual(tooBig.ok, false)
  if (!tooBig.ok) assert.strictEqual(tooBig.code, 'document_too_large')

  const empty = ok('image/jpeg', 0)
  assert.strictEqual(empty.ok, false)
  if (!empty.ok) assert.strictEqual(empty.code, 'document_empty')

  // each upload has a key of its own, so a refused upload never writes over the
  // file its request already holds, even one of the same type
  const key = supportingDocumentKey('tenant-1', 'instr-1', 'req-1', 'upload-1', 'pdf')
  assert.strictEqual(key, 't/tenant-1/supporting-documents/instr-1/req-1/upload-1.pdf')
  assert.strictEqual(supportingDocumentKey('tenant-1', 'instr-1', 'req-1', 'upload-1', 'pdf'), key)
  assert.notStrictEqual(supportingDocumentKey('tenant-1', 'instr-1', 'req-1', 'upload-2', 'pdf'), key)
  assert.notStrictEqual(supportingDocumentKey('tenant-1', 'instr-2', 'req-1', 'upload-1', 'pdf'), key)
  // …and two studios never share a path, even for identical ids: one studio's
  // health documents must not be addressable from the other's namespace.
  assert.notStrictEqual(supportingDocumentKey('tenant-2', 'instr-1', 'req-1', 'upload-1', 'pdf'), key)
}

test('a Supporting Document is taken by a pending or approved request only, and the refusal names the status it reached', () => {
  for (const status of ['pending', 'approved'] as const) {
    assert.deepStrictEqual(checkRequestTakesDocument(status), { ok: true }, status)
  }
  for (const status of ['rejected', 'withdrawn', 'cancelled', 'revoked'] as const) {
    const refused = checkRequestTakesDocument(status)
    assert.strictEqual(refused.ok, false, status)
    if (refused.ok) continue
    assert.strictEqual(refused.code, 'document_request_closed', status)
    assert.match(refused.message, new RegExp(`This request was ${status}\\.`), status)
  }
})

// -- medical over a rule: never refused, always reported (§17) ----------------
{
  const MON = '2026-08-17'
  const TUE = '2026-08-18'
  const peer = (
    instructorName: string,
    from: string,
    to: string,
    o: { type?: LeaveType } = {},
  ): LeaveCapPeer => ({
    instructorId: instructorName,
    instructorName,
    type: o.type ?? 'annual',
    ...leaveWindow(from, to, 'none'),
  })
  const ask = (
    type: LeaveType,
    from: string,
    to: string,
    peers: LeaveCapPeer[],
    o: { conflictsWith?: string[]; studyCap?: number } = {},
  ) => ({
    type,
    conflictPartnerIds: o.conflictsWith ?? [],
    window: leaveWindow(from, to, 'none'),
    timezone: SINGAPORE,
    peers,
    studyCap: o.studyCap ?? 1,
  })

  // THE case this exists for: medical breaching a declared conflict. It is
  // accepted…
  const breach = ask('medical', TUE, TUE, [peer('Bob', TUE, TUE)], { conflictsWith: ['Bob'] })
  assert.deepStrictEqual(checkLeaveCaps(breach), { ok: true }, 'medical is never refused')
  // …and reported to the admins, who see a colleague's Leave Type anyway, so the
  // refusal's redaction does not apply: the partner is named and cover is asked for
  assert.strictEqual(
    leaveCapWarning(breach),
    '⚠️ This breaches a declared leave conflict: Bob is also away on 18 Aug 2026. ' +
      'Cover has to be arranged.',
    'the admins are told the pair is away together',
  )
  const over = leaveCapExceedance(breach)
  assert.strictEqual(over?.rule, 'conflict', 'the exceedance names the rule that produced it')
  assert.strictEqual(over?.cap, 1, 'a declared pair is a counted set with a cap of 1')
  assert.strictEqual(over?.away.length, 1, 'and who else is away at the peak')

  // the study cap's warning is the other sentence, and names the type rather
  // than the people
  const overStudy = ask('study', TUE, TUE, [peer('Alice', TUE, TUE, { type: 'study' })])
  assert.strictEqual(
    leaveCapWarning(overStudy),
    '⚠️ This puts 2 instructors on study leave on 18 Aug 2026, above the cap of 1.',
  )
  assert.strictEqual(leaveCapExceedance(overStudy)?.rule, 'study_cap')

  // nothing to report when nothing is breached — the variable is empty, not absent
  assert.strictEqual(
    leaveCapWarning(ask('medical', TUE, TUE, [peer('Alice', TUE, TUE)], { conflictsWith: ['Bob'] })),
    '',
    'a colleague who is not a declared partner carries no warning line',
  )
  assert.strictEqual(leaveCapWarning(ask('medical', MON, TUE, [])), '', 'nobody away, nothing said')

  // an instructor with no declared conflicts is measured by nothing medical
  // touches, however full the day is — the Study Leave cap counts study only
  assert.strictEqual(
    leaveCapWarning(ask('medical', TUE, TUE, [peer('Alice', TUE, TUE), peer('Cara', TUE, TUE)])),
    '',
    'no declarations, nothing to breach',
  )

  // the warning is the same measurement the refusal uses: whatever a non-medical
  // request would be refused for, is what gets reported
  const refusable = ask('annual', TUE, TUE, [peer('Bob', TUE, TUE)], { conflictsWith: ['Bob'] })
  assert.strictEqual(checkLeaveCaps(refusable).ok, false, 'annual over a conflict is still refused')
  assert.match(
    leaveCapWarning(refusable),
    /Bob is also away on 18 Aug 2026/,
    'the report and the refusal measure the same thing',
  )

  // the peak is still a peak, not a headcount: Alice Monday, Cara Tuesday, a
  // medical study-capped request across both — two away at once, which a cap of
  // 2 allows
  assert.strictEqual(
    leaveCapWarning(
      ask(
        'study',
        MON,
        TUE,
        [peer('Alice', MON, MON, { type: 'study' }), peer('Cara', TUE, TUE, { type: 'study' })],
        { studyCap: 2 },
      ),
    ),
    '',
    'overlapping colleagues are not the number the cap measures',
  )
}

console.log('leave rules.test ok')
