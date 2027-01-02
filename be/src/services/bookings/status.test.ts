import assert from 'node:assert/strict'
import test from 'node:test'
import type { RosterBooking } from './attendance-table'
import { attendanceTable } from './attendance-table'
import {
  choicesForOlderPortal,
  statusOptions,
  type BookingStatus,
  type CreditEffect,
  type NoCreditReason,
  type StatusFacts,
} from './status'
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
  creditReturned: false,
  creditsBefore: 0,
  package: pkg(),
  cancelledOnClassPass: false,
  memberBlocked: false,
  classFull: false,
  otherBooking: null,
  ...over,
})
type Pkg = NonNullable<StatusFacts['package']>
function pkg(over: Partial<Pkg> = {}): Pkg {
  return { voided: false, expiresAt: at(30 * DAY), remaining: 4, onHold: false, ...over }
}
const options = (over: Partial<StatusFacts>, now = at(MINUTE), mayCancel = true) => statusOptions(facts(over), { now, mayCancel })
const offered = (over: Partial<StatusFacts>, now?: Date, mayCancel?: boolean) => options(over, now, mayCancel).map(c => c.to)
const STATUSES: BookingStatus[] = ['booked', 'attended', 'no_show', 'late_cancel', 'cancelled']
/** As each status stands for a booking that spent one credit. */
const standing = (status: BookingStatus) => ({ status, creditReturned: status === 'cancelled' })

test('CHK-81 CHK-108 a booking may become any of the other four, a year before its class, as it starts and a year after', () => {
  for (const now of [at(-365 * DAY), at(-1), at(0), at(365 * DAY)]) {
    for (const status of STATUSES) {
      assert.deepEqual(offered(standing(status), now), STATUSES.filter(s => s !== status), `${status} at ${now.toISOString()}`)
    }
  }
})

test('CHK-34 CHK-81 a No-show is always asked about, Attended only before attendance opens, to the minute, and taking a mark back never', () => {
  const asks = (status: BookingStatus, to: BookingStatus, now: Date) => {
    const c = options({ status }, now).find(o => o.to === to)!
    return [c.confirm, c.early]
  }
  assert.deepEqual(asks('booked', 'attended', at(-30 * MINUTE - 1)), [true, true])
  assert.deepEqual(asks('booked', 'attended', at(-30 * MINUTE)), [false, false])
  assert.deepEqual(asks('booked', 'attended', at(-1)), [false, false])
  assert.deepEqual(asks('no_show', 'attended', at(0)), [false, false])
  assert.deepEqual(asks('booked', 'no_show', at(-1)), [true, true])
  assert.deepEqual(asks('booked', 'no_show', at(0)), [true, false])
  for (const status of ['attended', 'no_show'] as const) assert.deepEqual(asks(status, 'booked', at(-DAY)), [false, false])
})

test('CHK-82 a private session and a ClassPass booking offer only what they allow; a cancelled class nothing but a Late cancel’s credit', () => {
  assert.deepEqual(offered({ kind: 'pt' }, at(-DAY)), ['attended', 'no_show'])
  assert.deepEqual(offered({ kind: 'pt', status: 'attended' }, at(-DAY)), ['booked', 'no_show'])
  assert.deepEqual(offered({ kind: 'pt', status: 'cancelled' }), [])
  const classPass = { source: 'classpass', creditsUsed: 0, package: null } as const
  assert.deepEqual(offered(classPass), ['attended', 'no_show', 'cancelled'])
  assert.deepEqual(offered({ ...classPass, status: 'cancelled' }), ['booked', 'attended', 'no_show'], 'staff took it off')
  assert.deepEqual(offered({ ...classPass, status: 'cancelled', cancelledOnClassPass: true }), [])
  for (const status of ['booked', 'attended', 'no_show', 'cancelled'] as const) assert.deepEqual(offered({ status, sessionActive: false }), [])
  assert.deepEqual(offered({ status: 'late_cancel', sessionActive: false }), ['cancelled'])
})

test('CXL-119 a blocked member’s booking is brought back only once the class has started; before that each choice is there and says it can’t be', () => {
  for (const status of ['cancelled', 'late_cancel'] as const) {
    const stopped = (now: Date) => options({ status, memberBlocked: true }, now).map(c => [c.to, c.blocked])
    assert.deepEqual(stopped(at(-1)).filter(([, no]) => no).map(([to]) => to), LIVE)
    assert.equal(stopped(at(-1)).length, 4, 'the other two are theirs to change')
    assert.ok(stopped(at(0)).every(([, no]) => !no))
  }
  assert.ok(options({ memberBlocked: true }, at(-DAY)).every(c => !c.blocked), 'a booking that stands is any other')
})

test('CHK-83 without Manage rosters, attendance is offered, and neither a cancel nor bringing one back is', () => {
  assert.deepEqual(offered({}, undefined, false), ['attended', 'no_show'])
  for (const status of ['late_cancel', 'cancelled'] as const) assert.deepEqual(offered({ status }, undefined, false), [])
})

/** Live to live, live to each cancel, and back: what each does with the credit and the place. */
const LIVE: BookingStatus[] = ['booked', 'attended', 'no_show']
type Expected = { credit: CreditEffect; why?: NoCreditReason }
const TABLE: {
  name: string
  facts: Partial<StatusFacts>
  /** Cancelled from live, or from a Late cancel. */
  cancels: Expected
  /** Back from Cancelled, to live or to a Late cancel. */
  comesBack: Expected
  /** Between live statuses, to a Late cancel, and back from one. */
  stays: Expected
}[] = [
  { name: 'a credit', facts: {}, cancels: { credit: 'returned' }, comesBack: { credit: 'taken' }, stays: { credit: 'kept' } },
  {
    name: 'an unlimited plan',
    facts: { creditsUsed: 0, package: pkg({ remaining: null }) },
    cancels: { credit: 'none' },
    comesBack: { credit: 'none' },
    stays: { credit: 'none' },
  },
  {
    name: 'a package that covered the class and has ended since',
    facts: { package: pkg({ expiresAt: at(0) }) },
    cancels: { credit: 'returned' },
    comesBack: { credit: 'taken' },
    stays: { credit: 'kept' },
  },
  {
    name: 'a package that ended before the class',
    facts: { package: pkg({ expiresAt: at(-1) }) },
    cancels: { credit: 'returned' },
    comesBack: { credit: 'none', why: 'package_ended' },
    stays: { credit: 'kept' },
  },
  {
    name: 'an empty package',
    facts: { package: pkg({ remaining: 0 }) },
    cancels: { credit: 'returned' },
    comesBack: { credit: 'none', why: 'package_empty' },
    stays: { credit: 'kept' },
  },
  {
    name: 'a refunded package',
    facts: { package: pkg({ voided: true, remaining: 0 }) },
    cancels: { credit: 'none', why: 'package_refunded' },
    comesBack: { credit: 'none', why: 'package_refunded' },
    stays: { credit: 'kept' },
  },
  {
    name: 'a package being refunded',
    facts: { package: pkg({ onHold: true }) },
    cancels: { credit: 'returned' },
    comesBack: { credit: 'none', why: 'package_on_hold' },
    stays: { credit: 'kept' },
  },
  {
    name: 'no package recorded',
    facts: { package: null },
    cancels: { credit: 'none', why: 'no_package' },
    comesBack: { credit: 'none', why: 'no_package' },
    stays: { credit: 'kept' },
  },
]

for (const row of TABLE) {
  test(`CXL-104 every change from and to each status, paid by ${row.name}: the credit, the place, and whether it asks`, () => {
    for (const from of STATUSES) {
      const choices = options({ ...row.facts, ...standing(from) })
      assert.equal(choices.length, 4)
      for (const c of choices) {
        const [wasLive, goesLive] = [LIVE.includes(from), LIVE.includes(c.to)]
        const expected = c.to === 'cancelled' ? row.cancels : from === 'cancelled' ? row.comesBack : row.stays
        assert.deepEqual(
          { credit: c.credit, why: c.noCredit, frees: c.freesPlace, takes: c.takesPlace, asks: c.confirm },
          {
            credit: expected.credit,
            why: expected.why ?? null,
            frees: wasLive && !goesLive,
            takes: !wasLive && goesLive,
            asks: !(wasLive && goesLive) || c.to === 'no_show',
          },
          `${from} to ${c.to}`,
        )
      }
    }
  })
}

test('CXL-95 each change says what it does with the credit, and which ones ask first', () => {
  assert.deepEqual(
    options({ creditsUsed: 2 }).map(c => [c.to, c.credit, c.credits, c.freesPlace, c.confirm]),
    [
      ['attended', 'kept', 2, false, false],
      ['no_show', 'kept', 2, false, true],
      ['late_cancel', 'kept', 2, true, true],
      ['cancelled', 'returned', 2, true, true],
    ],
  )
  const spentNothing = options({ creditsUsed: 0 })
  assert.ok(spentNothing.every(c => c.credit === 'none'))
  const ended = options({ package: pkg({ expiresAt: at(0) }) }).find(c => c.to === 'cancelled')!
  assert.deepEqual([ended.credit, ended.packageEnded], ['returned', true], 'as a staff cancel has always returned it')
  const refunded = options({ package: pkg({ voided: true, expiresAt: at(DAY) }) }).find(c => c.to === 'cancelled')!
  assert.equal(refunded.credit, 'none')
})

test('CXL-97 a Late cancel whose credit can’t go back becomes Cancelled all the same, and says why nothing comes back', () => {
  const cancels = (held: StatusFacts['package'], creditsUsed = 1) => {
    const c = options({ status: 'late_cancel', package: held, creditsUsed }).find(o => o.to === 'cancelled')!
    return [c.credit, c.noCredit, c.packageEnded]
  }
  assert.deepEqual(cancels(null), ['none', 'no_package', false])
  assert.deepEqual(cancels(pkg({ voided: true })), ['none', 'package_refunded', false])
  assert.deepEqual(cancels(pkg({ expiresAt: at(0) })), ['returned', null, true], 'it goes back, and can’t be used')
  assert.deepEqual(cancels(pkg({ expiresAt: null })), ['returned', null, false], 'a package not started yet')
  assert.deepEqual(cancels(null, 0), ['none', null, false])
  assert.deepEqual(cancels(pkg({ expiresAt: at(0), remaining: null }), 0), ['none', null, false], 'an Unlimited Plan since ended')
})

test('CXL-105 what a booking brought back spends: a class of two credits all or nothing, a price it was let off before, never one it still holds', () => {
  const back = (over: Partial<StatusFacts>) => {
    const c = options({ status: 'cancelled', creditReturned: true, ...over }).find(o => o.to === 'booked')!
    return [c.credit, c.credits, c.noCredit, c.startsPackage]
  }
  assert.deepEqual(back({ creditsUsed: 2, package: pkg({ remaining: 2 }) }), ['taken', 2, null, false])
  assert.deepEqual(back({ creditsUsed: 2, package: pkg({ remaining: 1 }) }), ['none', 0, 'package_empty', false])
  // Brought back once with the package empty, so it spends nothing; cancelled, and the package is topped up.
  assert.deepEqual(back({ creditsUsed: 0, creditsBefore: 1, creditReturned: false }), ['taken', 1, null, false])
  assert.deepEqual(back({ creditsUsed: 0, creditsBefore: 1, package: pkg({ remaining: 0 }) }), ['none', 0, 'package_empty', false])
  // Its cancel returned nothing, though the package was there to take it.
  assert.deepEqual(back({ creditReturned: false }), ['kept', 1, null, false])
  // Staff had set the package back to not started.
  assert.deepEqual(back({ package: pkg({ expiresAt: null }) }), ['taken', 1, null, true])
  assert.deepEqual(back({ creditsUsed: 0, package: pkg({ expiresAt: null, remaining: null }) }), ['none', 0, null, true])
  // Ended since the class it covered: the credit this booking gave back is still there, but for what stops any package.
  const ended = { expiresAt: at(DAY) }
  const later = (over: Partial<StatusFacts>) => {
    const c = options({ status: 'cancelled', creditReturned: true, ...over }, at(2 * DAY)).find(o => o.to === 'attended')!
    return [c.credit, c.noCredit]
  }
  assert.deepEqual(later({ package: pkg(ended) }), ['taken', null])
  assert.deepEqual(later({ package: pkg({ ...ended, remaining: 0 }) }), ['none', 'package_empty'])
  assert.deepEqual(later({ package: pkg({ ...ended, onHold: true }) }), ['none', 'package_on_hold'])
  assert.deepEqual(later({ package: pkg({ ...ended, voided: true }) }), ['none', 'package_refunded'])
})

test('CXL-120 a booking with nothing paying for it says so: an Unlimited Plan ended, refunded or on hold, and a Late cancel that was let off its credit', () => {
  const back = (over: Partial<StatusFacts>) => {
    const c = options({ status: 'cancelled', creditsUsed: 0, ...over }, at(2 * DAY)).find(o => o.to === 'attended')!
    return [c.credit, c.noCredit]
  }
  for (const status of ['cancelled', 'late_cancel'] as const) {
    assert.deepEqual(back({ status, package: pkg({ remaining: null }) }), ['none', null])
    assert.deepEqual(back({ status, package: pkg({ remaining: null, expiresAt: at(-DAY) }) }), ['none', 'package_ended'])
    assert.deepEqual(back({ status, package: pkg({ remaining: null, expiresAt: at(DAY) }) }), ['none', 'package_ended'])
    assert.deepEqual(back({ status, package: pkg({ remaining: null, voided: true }) }), ['none', 'package_refunded'])
    assert.deepEqual(back({ status, package: pkg({ remaining: null, onHold: true }) }), ['none', 'package_on_hold'])
    assert.deepEqual(back({ status, creditsBefore: 1, package: pkg({ remaining: 0 }) }), ['none', 'package_empty'])
    assert.deepEqual(back({ status, creditsBefore: 1 }), ['taken', null], 'and is charged once the package can pay')
  }
})

test('CXL-106 a place is taken only on the way back, and says when the class is full or the member is on it already', () => {
  const other = { id: 'b2', code: 'RT-000002', status: 'attended' } as const
  for (const status of ['late_cancel', 'cancelled'] as const) {
    for (const c of options({ status, classFull: true, otherBooking: other })) {
      const live = LIVE.includes(c.to)
      assert.deepEqual([c.takesPlace, c.full, c.other], [live, live, live ? other : null], `${status} to ${c.to}`)
    }
  }
  assert.ok(options({ classFull: true }).every(c => !c.takesPlace && !c.full))
})

test('CHK-109 a portal tab from before is sent only the choices it has words for, and is not told to ask before Attended', () => {
  const older = (over: Partial<StatusFacts>, now?: Date) =>
    choicesForOlderPortal(over.status ?? 'booked', options(over, now)).map(c => [c.to, c.confirm])
  assert.deepEqual(older({}, at(-DAY)), [
    ['attended', false],
    ['no_show', true],
    ['late_cancel', true],
    ['cancelled', true],
  ])
  assert.deepEqual(older({ status: 'late_cancel' }), [['cancelled', true]])
  assert.deepEqual(older({ status: 'late_cancel', package: null }), [], 'it would say no credit was spent')
  assert.deepEqual(older({ status: 'cancelled' }), [])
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
