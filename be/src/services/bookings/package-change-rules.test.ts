import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { ACCEPTS_ALL } from '../packages/selection'
import {
  changeBlockedBy,
  planChange,
  readOptions,
  type Asked,
  type BookedClass,
  type ChangeableBooking,
  type HeldPackage,
} from './package-change-rules'

const SINGAPORE = 'Asia/Singapore'
const NOW = new Date('2026-12-31T08:00:00Z')
const YESTERDAY = new Date('2026-12-30T05:30:00Z')
const asked: Asked = { now: NOW, timezone: SINGAPORE }

const HOME = 'loc-harbour'
const YOGA = 'entity-yoga'

let seq = 0
const bundle = (over: Partial<HeldPackage> = {}): HeldPackage => ({
  id: `pkg-${++seq}`,
  kind: 'credit_bundle',
  name: '10 Group Classes',
  sourceClassPackageId: 'cat-bundle',
  entityId: YOGA,
  expiresAt: new Date('2027-06-09T04:00:00Z'),
  locationId: null,
  locationName: null,
  durationMonths: null,
  validityDays: 180,
  creditsOrSessionsRemaining: 5,
  crossLocationPaidSgd: null,
  refundInProgress: false,
  paymentDisputed: false,
  purchasedAt: new Date('2026-08-12T04:00:00Z'),
  total: 10,
  amountPaidSgd: '400.00',
  active: true,
  voided: false,
  ...over,
})
const plan = (over: Partial<HeldPackage> = {}): HeldPackage =>
  bundle({
    kind: 'unlimited',
    name: 'Unlimited 3',
    sourceClassPackageId: 'cat-plan',
    locationId: HOME,
    locationName: 'Harbour',
    durationMonths: 3,
    validityDays: null,
    creditsOrSessionsRemaining: null,
    total: null,
    ...over,
  })

const paidBy = (p: HeldPackage | null, over: Partial<ChangeableBooking> = {}): ChangeableBooking => ({
  id: 'bk',
  clientId: 'client',
  clientName: 'Hugo',
  kind: 'class',
  source: 'direct',
  state: 'confirmed',
  creditsUsed: p?.kind === 'unlimited' ? 0 : 1,
  lastCharged: p?.kind === 'unlimited' ? 0 : 1,
  clientPackageId: p?.id ?? null,
  ...over,
})
const cls = (over: Partial<BookedClass> = {}): BookedClass => ({
  id: 'class',
  title: 'Vinyasa',
  startsAt: YESTERDAY,
  locationId: HOME,
  locationName: 'Harbour',
  entityId: YOGA,
  creditCost: 1,
  lifecycle: 'active',
  rule: ACCEPTS_ALL,
  ...over,
})

const planned = (from: HeldPackage, to: HeldPackage, bk: Partial<ChangeableBooking> = {}, c: Partial<BookedClass> = {}) => {
  const r = planChange(paidBy(from, bk), cls(c), from, to, asked)
  assert.ok(r.ok, JSON.stringify(r))
  return r.plan
}
const refused = (from: HeldPackage, to: HeldPackage, c: Partial<BookedClass> = {}) => {
  const r = planChange(paidBy(from), cls(c), from, to, asked)
  assert.ok(!r.ok, 'expected a refusal')
  return r.refusal
}
const blocked = (p: HeldPackage | null, bk: Partial<ChangeableBooking> = {}, c: Partial<BookedClass> = {}, at = asked) =>
  changeBlockedBy(paidBy(p, bk), cls(c), p, at)?.reason ?? null

describe('package change rules', () => {
  test('PKG-119 a class may have started up to 30 of the studio’s calendar days ago, to the day and not the hour', () => {
    const p = bundle()
    // 31 Dec in Singapore. 1 Dec is 30 days ago, from its first minute to its last.
    assert.equal(blocked(p, {}, { startsAt: new Date('2026-11-30T16:00:00Z') }), null, '1 Dec 00:00 in Singapore')
    assert.equal(blocked(p, {}, { startsAt: new Date('2026-11-30T15:59:00Z') }), 'class_too_old', '30 Nov 23:59 in Singapore')
    // The same instant is 1 Dec in Auckland, where today is 31 Dec too.
    assert.equal(
      blocked(p, {}, { startsAt: new Date('2026-11-30T15:59:00Z') }, { now: NOW, timezone: 'Pacific/Auckland' }),
      null,
    )
    assert.equal(blocked(p, {}, { startsAt: new Date('2027-03-01T00:00:00Z') }), null, 'still to come')
  })

  test('PKG-120 what refuses a booking whichever package is chosen, and attendance never does', () => {
    const p = bundle()
    assert.equal(blocked(p), null)
    assert.equal(blocked(p, { state: 'no_show' }), null)
    assert.equal(blocked(p, { state: 'cancelled' }), 'booking_cancelled')
    assert.equal(blocked(p, {}, { lifecycle: 'cancelled' }), 'class_cancelled')
    assert.equal(blocked(null, { source: 'classpass' }), 'classpass')
    assert.equal(blocked(null), 'no_package')
    assert.equal(blocked(bundle({ voided: true })), 'package_voided')
    assert.equal(blocked(bundle({ refundInProgress: true })), 'package_refund_in_progress')
    assert.equal(blocked(bundle({ paymentDisputed: true })), null, 'what it paid for stands until the bank decides')
    assert.equal(blocked(p, { creditsUsed: null }), 'charge_unknown')
    assert.equal(blocked(plan(), { creditsUsed: null }), null, 'an Unlimited Plan is never charged')
    assert.equal(changeBlockedBy(paidBy(p, { kind: 'pt' }), null, p, asked)?.reason, 'not_a_class')
  })

  test('PKG-111 every other package is listed once, those that can pay first in use first, each other with its reason in words', () => {
    const paying = bundle()
    const held = [
      paying,
      bundle({ id: 'ended-since', name: 'Ended since', expiresAt: new Date('2026-12-30T09:00:00Z'), active: false }),
      bundle({ id: 'waiting', name: 'Waiting', expiresAt: null }),
      plan({ id: 'running', expiresAt: new Date('2027-01-24T04:00:00Z') }),
      bundle({ id: 'pt', kind: 'pt', creditsOrSessionsRemaining: 3 }),
      bundle({ id: 'expired', expiresAt: new Date('2026-12-01T17:00:00Z'), active: false, creditsOrSessionsRemaining: 1 }),
      bundle({ id: 'spent', creditsOrSessionsRemaining: 0, active: false }),
      bundle({ id: 'refunded', voided: true, active: false }),
      bundle({ id: 'other-entity', entityId: 'entity-pilates' }),
      plan({ id: 'other-location', locationId: 'loc-parkside', locationName: 'Parkside' }),
      bundle({ id: 'switched-off', active: false }),
    ]
    const { canPay, cannotPay } = readOptions(paidBy(paying), cls(), paying, held, asked)
    assert.deepEqual(canPay.map(o => o.pkg.id), ['running', 'waiting', 'ended-since'])
    assert.deepEqual(Object.fromEntries(cannotPay.map(o => [o.pkg.id, o.refusal!.message])), {
      pt: 'For private training only',
      expired: 'Expired 2 Dec 2026, before this class',
      spent: 'No credits left',
      refunded: 'Refunded',
      'other-entity': 'Not for this class',
      'other-location': 'For Parkside only',
      'switched-off': 'No longer in use',
    })
  })

  test('PKG-121 a package that ends before a class still to come says when it would end, started or not', () => {
    const soon = { startsAt: new Date('2027-03-01T04:00:00Z') }
    assert.equal(
      refused(bundle(), bundle({ name: 'Short', expiresAt: new Date('2027-02-01T04:00:00Z') }), soon).message,
      'Short can’t pay for this class: Expires 1 Feb 2027, before this class.',
    )
    assert.equal(
      refused(bundle(), bundle({ name: 'Short', expiresAt: null, validityDays: 30 }), soon).message,
      'Short can’t pay for this class: Would expire 30 Jan 2027, before this class.',
    )
    assert.equal(refused(bundle(), bundle({ creditsOrSessionsRemaining: 0 })).reason, 'insufficient_credits')
    const p = bundle()
    assert.equal(refused(p, p).reason, 'same_package')
  })

  test('PKG-115 the charge moved is the booking’s own, not what the class costs now', () => {
    const between = planned(bundle(), bundle(), { creditsUsed: 1 }, { creditCost: 3 })
    assert.deepEqual([between.from.creditsReturned, between.to.creditsCharged], [1, 1])
    const dear = planned(bundle(), bundle(), { creditsUsed: 2 }, { creditCost: 1 })
    assert.deepEqual([dear.from.creditsReturned, dear.to.creditsCharged], [2, 2])
    // A plan was never charged, so the class costs what it costs today.
    const off = planned(plan(), bundle(), {}, { creditCost: 2 })
    assert.deepEqual([off.from.creditsReturned, off.to.creditsCharged, off.to.remainingAfter], [0, 2, 3])
    const short = planChange(paidBy(bundle(), { creditsUsed: 2 }), cls(), bundle(), bundle({ creditsOrSessionsRemaining: 1 }), asked)
    assert.ok(!short.ok)
    assert.match(short.refusal.message, /1 credit left, and this class needs 2/)
  })

  test('PKG-141 a booking brought back with no credit taken costs what it was last charged, nothing goes back for it, and one booked free stays free', () => {
    const unpaid = planned(bundle({ creditsOrSessionsRemaining: 0 }), bundle(), { creditsUsed: 0, lastCharged: 2 }, { creditCost: 4 })
    assert.deepEqual([unpaid.from.creditsReturned, unpaid.to.creditsCharged, unpaid.to.remainingAfter], [0, 2, 3])
    const free = planned(bundle(), bundle(), { creditsUsed: 0, lastCharged: 0 }, { creditCost: 2 })
    assert.equal(free.to.creditsCharged, 0, 'the class has a price since')
  })

  test('PKG-116 a credit going back to an expired package warns that it can’t be used, and a plan that spent nothing does not', () => {
    const ended = bundle({ name: 'Old pack', expiresAt: new Date('2026-12-30T17:00:00Z'), active: false })
    const { warnings } = planned(ended, plan())
    assert.deepEqual(warnings, [
      {
        code: 'returned_credit_unusable',
        title: 'Old pack expired on 31 Dec 2026.',
        message: 'The credit goes back to it, but Hugo can’t use it unless the package is extended.',
      },
    ])
    assert.deepEqual(planned(plan({ expiresAt: new Date('2026-12-30T17:00:00Z') }), bundle()).warnings, [])
    assert.deepEqual(planned(bundle(), plan()).warnings, [])
  })

  test('PKG-117 a package not started starts from now and says when it would end', () => {
    const waiting = bundle({ name: '20 Group Classes', expiresAt: null, creditsOrSessionsRemaining: 20, validityDays: 181 })
    const { to, warnings } = planned(bundle(), waiting)
    assert.deepEqual([to.starts, to.expiresAt.toISOString(), to.remainingAfter], [true, '2027-06-30T08:00:00.000Z', 19])
    assert.deepEqual(warnings, [
      {
        code: 'starts_package',
        title: 'This starts 20 Group Classes.',
        message: 'It hasn’t been used yet. Its countdown would start today and it would expire on 30 Jun 2027.',
      },
    ])
  })
})
