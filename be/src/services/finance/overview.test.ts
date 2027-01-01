import assert from 'node:assert'
import { salesByCategory } from './overview'
import { summarizeFinance } from './totals'
import type { MoneyEvent } from './events'

const at = (iso: string) => new Date(iso)

function ev(p: Partial<MoneyEvent> & { kind: MoneyEvent['kind']; type: MoneyEvent['type'] }): MoneyEvent {
  return {
    id: 'x-1',
    occurredAt: at('2026-06-01T02:00:00.000Z'),
    variant: null,
    party: null,
    locationId: null,
    locationName: null,
    entityId: null,
    entityName: null,
    listPriceSgd: null,
    paidSgd: null,
    promoCode: null,
    refunded: false,
    complimentary: false,
    instructorId: null,
    instructorName: null,
    paySgd: null,
    payKind: null,
    classTypeId: null,
    endsAt: null,
    sessionType: null,
    ...p,
  }
}

const of = (rows: ReturnType<typeof salesByCategory>, c: string) =>
  rows.find(r => r.category === c)!

// -- every class-shaped product lands in one bucket ---------------------------
// Credit, Unlimited, Trial and the Add-On are four products and one question.
{
  const rows = salesByCategory(
    summarizeFinance([
      ev({ kind: 'purchase', type: 'credit', listPriceSgd: '300.00', paidSgd: '270.00' }),
      ev({ kind: 'purchase', type: 'unlimited', id: 'b', listPriceSgd: '200.00', paidSgd: '200.00' }),
      ev({ kind: 'purchase', type: 'trial', id: 'c', listPriceSgd: '30.00', paidSgd: '0.00' }),
      ev({ kind: 'addon', type: 'addon', id: 'd', listPriceSgd: '50.00', paidSgd: '50.00' }),
    ]).rows,
  )
  assert.strictEqual(of(rows, 'classes').gross_sgd, 580)
  assert.strictEqual(of(rows, 'classes').collected_sgd, 520)
  assert.strictEqual(of(rows, 'classes').count, 4)
}

// -- the breakdown sums to the Gross tile -------------------------------------
// The whole reason it is regrouped from the same rows rather than re-queried.
{
  const summary = summarizeFinance([
    ev({ kind: 'purchase', type: 'credit', listPriceSgd: '300.00', paidSgd: '270.00' }),
    ev({ kind: 'workshop_ticket', type: 'workshop', id: 'w', listPriceSgd: '80.00', paidSgd: '80.00' }),
    ev({ kind: 'merch', type: 'merch', id: 'm', listPriceSgd: '45.00', paidSgd: '45.00' }),
    ev({ kind: 'corporate', type: 'corporate', id: 'k', listPriceSgd: '900.00', paidSgd: '900.00' }),
  ])
  const rows = salesByCategory(summary.rows)
  const summed = rows.reduce((n, r) => n + r.gross_sgd, 0)
  assert.strictEqual(summed, summary.totals.gross_sgd)
}

// -- a Complimentary Package is in no category's sales, and the page still adds
//    up --------------------------------------------------------------
// The tile and the breakdown are the same rows grouped twice, so a comp the
// headline Gross leaves out and a category Gross counts would be two answers to
// one question on one screen.
{
  const summary = summarizeFinance([
    ev({ kind: 'purchase', type: 'credit', listPriceSgd: '300.00', paidSgd: '270.00' }),
    ev({
      kind: 'purchase',
      type: 'credit',
      id: 'comp',
      listPriceSgd: '200.00',
      paidSgd: '0.00',
      complimentary: true,
    }),
  ])
  const rows = salesByCategory(summary.rows)
  assert.strictEqual(of(rows, 'classes').gross_sgd, 300, 'the comp is not in the category')
  assert.strictEqual(of(rows, 'classes').count, 1, 'nor counted as a sale')
  assert.strictEqual(
    rows.reduce((n, r) => n + r.gross_sgd, 0),
    summary.totals.gross_sgd,
    'the breakdown still sums to the Gross tile',
  )
}

// -- paying an instructor for a workshop is not selling a workshop ------------
// Both rows carry type 'workshop'; only one of them is money coming in.
{
  const rows = salesByCategory(
    summarizeFinance([
      ev({ kind: 'workshop_ticket', type: 'workshop', listPriceSgd: '80.00', paidSgd: '80.00' }),
      ev({
        kind: 'instructor_pay',
        type: 'workshop',
        id: 'p',
        instructorId: 'i-1',
        instructorName: 'Mei',
        paySgd: '200.00',
        payKind: 'workshop',
      }),
    ]).rows,
  )
  assert.strictEqual(of(rows, 'workshops').count, 1)
  assert.strictEqual(of(rows, 'workshops').gross_sgd, 80)
}

// -- a category with no sales reports zero, it does not vanish ----------------
// A missing row reads as "we don't track that"; a zero reads as "nothing sold".
{
  const rows = salesByCategory(summarizeFinance([]).rows)
  assert.strictEqual(rows.length, 5)
  assert.ok(rows.every(r => r.gross_sgd === 0 && r.count === 0))
}

console.log('finance/overview.test.ts ok')
