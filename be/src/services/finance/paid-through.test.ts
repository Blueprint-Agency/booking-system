import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inOneShare, NOT_RECORDED, paidWhere, revenueByPayment, shareOut, sharesPaid, type Share, type Tender } from './paid-through'

const card = { through: 'stripe', method: 'card', in_app: true } as const
const paynow = { through: 'not_stripe', method: 'paynow', in_app: true } as const
const share = (tender: Tender, amount_sgd: number): Share => ({ ...tender, amount_sgd })
const row = (paid_through: readonly Share[], complimentary = false) => ({ paid_through, complimentary })

const sharesOf = (...args: Parameters<typeof shareOut>) => shareOut(...args).map(r => r.shares)
const feesOf = (...args: Parameters<typeof shareOut>) => shareOut(...args).map(r => [r.fee.sgd, r.fee.missing])

test('FIN-129 a sale’s payments are handed out over its rows whole, to the cent', () => {
  const rows = sharesOf(['99.99', '0.02'], [{ ...card, amountSgd: '33.34' }, { ...paynow, amountSgd: '66.67' }])
  assert.deepEqual(rows, [[share(card, 33.34), share(paynow, 66.65)], [share(paynow, 0.02)]])
  // Two payments the same way are one share, and nothing paid is no share.
  assert.deepEqual(sharesOf(['50.00', '0.00'], [{ ...card, amountSgd: '20.00' }, { ...card, amountSgd: '30.00' }]), [[share(card, 50)], []])
})

test('FIN-129 a row whose amount staff corrected still adds up to itself', () => {
  const payments = [{ ...card, amountSgd: '40.00' }, { ...paynow, amountSgd: '20.00' }]
  assert.deepEqual(sharesOf(['50.00'], payments), [[share(card, 40), share(paynow, 10)]])
  assert.deepEqual(sharesOf(['75.00'], payments), [[share(card, 40), share(paynow, 35)]])
  assert.deepEqual(sharesOf(['10.00'], []), [[{ ...NOT_RECORDED, amount_sgd: 10 }]])
})

test('FIN-144 a fee goes with its payment, split as it is, and no cent of one is lost or counted twice', () => {
  assert.deepEqual(feesOf(['10.00', '10.00', '10.00'], [{ ...card, amountSgd: '30.00', feeSgd: '1.00' }]), [[0.33, 0], [0.34, 0], [0.33, 0]])
  // Two cards and PayNow to the studio, which costs nothing.
  const three = [{ ...card, amountSgd: '20.00', feeSgd: '1.10' }, { ...paynow, amountSgd: '5.00' }, { ...card, amountSgd: '25.00', feeSgd: '1.25' }]
  assert.deepEqual(feesOf(['50.00'], three), [[2.35, 0]])
  // Corrected down, even to nothing: Stripe kept it all the same.
  assert.deepEqual(feesOf(['5.00'], [{ ...card, amountSgd: '30.00', feeSgd: '1.00' }]), [[1, 0]])
  assert.deepEqual(feesOf(['0.00'], [{ ...card, amountSgd: '30.00', feeSgd: '1.00' }]), [[1, 0]])
  // A plan and an Add-On corrected to nothing since: all of it on the plan, which Stripe took money for.
  assert.deepEqual(feesOf(['300.00', '0.00'], [{ ...card, amountSgd: '360.00', feeSgd: '12.74' }]), [[12.74, 0], [null, 0]])
  assert.deepEqual(feesOf(['20.00', '10.00'], [{ ...card, amountSgd: '25.00', feeSgd: '1.00' }, { ...paynow, amountSgd: '10.00' }]), [[0.8, 0], [0.2, 0]])
  // Not recorded is said once a payment, beside what is. A fee of nought is a fee.
  assert.deepEqual(feesOf(['10.00', '20.00'], [{ ...card, amountSgd: '30.00', feeSgd: null }]), [[null, 1], [null, 0]])
  assert.deepEqual(feesOf(['50.00'], [{ ...card, amountSgd: '20.00', feeSgd: '0.00' }, { ...card, amountSgd: '30.00' }]), [[0, 1]])
  assert.deepEqual(feesOf(['5.00'], [{ ...paynow, amountSgd: '5.00' }]), [[null, 0]])
})

test('FIN-129 a refund comes off the side it was paid on, and a gift is in neither', () => {
  const rows = [
    row([share(card, 100), share(paynow, 50)]),
    row(inOneShare('-30.00', paynow)),
    row(inOneShare('12.00')),
    row([share(card, 999)], true),
  ]
  assert.deepEqual(revenueByPayment(rows), {
    stripe_sgd: 100,
    not_stripe_sgd: 32,
    not_stripe: [
      { method: 'paynow', amount_sgd: 20 },
      { method: null, amount_sgd: 12 },
    ],
  })
  assert.deepEqual(revenueByPayment([]), { stripe_sgd: 0, not_stripe_sgd: 0, not_stripe: [] })
})

test('FIN-130 one payment has to answer both how and through what', () => {
  const mixed = row([share(card, 100), share(paynow, 50)])
  assert.deepEqual(sharesPaid(mixed, { through: 'not_stripe' }), [share(paynow, 50)])
  assert.deepEqual(sharesPaid(mixed, { through: 'not_stripe', methods: ['card'] }), [])
  assert.deepEqual(sharesPaid(mixed, { through: 'not_recorded' }), [])
  assert.equal(sharesPaid(row(inOneShare('5.00')), { through: 'not_recorded' }).length, 1)
  assert.equal(sharesPaid(row(inOneShare('5.00')), { through: 'not_stripe' }).length, 1)
})

test('FIN-161 in the app or outside is where the customer paid, whoever held the money, and a sale paid both ways is in both', () => {
  const desk = { through: 'not_stripe', method: 'paynow', in_app: false } as const
  // PayNow staff confirmed in the app, and PayNow they typed in, are never one share.
  const [both] = sharesOf(['60.00'], [{ ...card, amountSgd: '10.00' }, { ...paynow, amountSgd: '20.00' }, { ...desk, amountSgd: '30.00' }])
  assert.deepEqual(both, [share(card, 10), share(paynow, 20), share(desk, 30)])
  const paid = (through: 'in_app' | 'outside', methods?: ('card' | 'paynow')[]) => sharesPaid(row(both!), { through, methods }).map(s => s.amount_sgd)
  assert.deepEqual([paid('in_app'), paid('outside')], [[10, 20], [30]])
  assert.deepEqual([paid('in_app', ['card']), paid('in_app', ['paynow']), paid('outside', ['paynow']), paid('outside', ['card'])], [[10], [20], [30], []])

  assert.equal(paidWhere(both!), 'both')
  assert.equal(paidWhere([share(paynow, 5)]), 'in_app')
  assert.equal(paidWhere(inOneShare('5.00')), 'outside', 'the app writes down every payment it takes')
  assert.equal(paidWhere([]), null)
})
