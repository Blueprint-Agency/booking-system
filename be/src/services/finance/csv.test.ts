import assert from 'node:assert'
import { financeCsv as financeCsvIn } from './csv'
import { summarizeFinance, type FinanceSummary } from './totals'
import type { MoneyEvent } from './events'

/** The studio these Singapore-dated cases are written for. */
const financeCsv = (summary: FinanceSummary) => financeCsvIn(summary, 'Asia/Singapore')

const at = (iso: string) => new Date(iso)

function ev(p: Partial<MoneyEvent> & { kind: MoneyEvent['kind'] }): MoneyEvent {
  return {
    id: 'x-1',
    occurredAt: at('2026-06-01T02:00:00.000Z'),
    type: 'credit',
    variant: 'Something',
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

const lines = (csv: string) => csv.split('\r\n')
/** A line's cells by heading. Only for lines with nothing quoted. */
const cells = (csv: string) => {
  const [header, ...rows] = lines(csv)
  return rows.map(row => Object.fromEntries(row.split(',').map((cell, i) => [header!.split(',')[i]!, cell])))
}

// -- a variant containing a comma cannot shift every later column ------------
{
  const csv = financeCsv(
    summarizeFinance([
      ev({
        kind: 'purchase',
        variant: '10-Class Pack, 6 months',
        party: 'Tan, Wei Ming',
        listPriceSgd: '300.00',
        paidSgd: '270.00',
      }),
    ]),
  )
  const [header, row] = lines(csv)
  assert.strictEqual(
    header,
    'Date,Time,Receipt no.,Customer,Item,Type,Location,Entity,Paid with,Paid in the app or outside,Amount through Stripe,Amount not through Stripe,List price,Discount,Promo code,Amount,Stripe fee,Staff,Refunded,Free,Recorded by',
  )
  // The quoted fields are one cell each, so the figures still land in the right
  // places: check those rather than counting commas.
  assert.ok(row?.endsWith(',"Tan, Wei Ming","10-Class Pack, 6 months",Credit,No location,No entity,Not recorded,Outside the app,0,270,300,30,,270,,,,,'), row)
}

// -- the Entity column names the Entity, or says "No entity" -------
{
  const body = cells(
    financeCsv(
      summarizeFinance([
        ev({ kind: 'purchase', id: 'p', listPriceSgd: '1.00', paidSgd: '1.00', entityId: 'e-1', entityName: 'Pilates' }),
        ev({ kind: 'merch', type: 'merch', id: 'm', listPriceSgd: '1.00', paidSgd: '1.00' }),
      ]),
    ),
  )
  assert.deepStrictEqual(body.map(l => [l.Type, l.Entity]), [['Credit', 'Pilates'], ['Merch', 'No entity']])
}

// -- who each is down to: whoever sold it, and on pay the instructor ---
{
  const sale = { of: 'purchase' as const, id: 's-1' }
  const csv = financeCsv(
    summarizeFinance([
      ev({ kind: 'merch', type: 'merch', paidSgd: '1.00', processedBy: { by: 'staff', staff_id: 'st-1', name: 'Lee, Jordan', sale } }),
      ev({ kind: 'merch', type: 'merch', paidSgd: '2.00', processedBy: { by: 'not_set', staff_id: null, name: 'Not set', sale } }),
      ev({ kind: 'instructor_pay', type: 'class', paySgd: '30.00', payKind: 'class', instructorId: 'i-1', instructorName: 'Mei' }),
      ev({ kind: 'instructor_pay', type: 'class', paySgd: null, payKind: 'class', instructorId: 'i-1', instructorName: 'Mei' }),
      ev({ kind: 'manual', type: 'manual', paySgd: '-20.00', payKind: 'manual', instructorId: 'i-1', instructorName: 'Mei' }),
    ]),
  )
  assert.ok(lines(csv)[1]?.endsWith(',1,,"Lee, Jordan",,,'), csv)
  // Money out is below zero, so the column adds up. No amount yet is words, not nought.
  assert.deepStrictEqual(
    cells(csv).slice(1).map(l => [l.Type, l.Customer, l.Amount, l.Staff]),
    [
      ['Merch', '', '2', 'Not set'],
      ['Class pay', '', '-30', 'Mei'],
      ['Class pay', '', 'Not set', 'Mei'],
      ['Deduction', '', '20', 'Mei'],
    ],
  )
}

// -- FIN-156 a customer's own sale says so, and never their name twice -------
{
  const sale = { of: 'purchase' as const, id: 's-1' }
  const [own] = cells(
    financeCsv(summarizeFinance([ev({ kind: 'merch', type: 'merch', party: 'Ada', paidSgd: '1.00', processedBy: { by: 'customer', staff_id: null, name: 'Ada', sale } })])),
  )
  assert.deepStrictEqual([own!.Customer, own!.Staff], ['Ada', 'Self-purchase'])
}

// -- a fee, and one that is not recorded -------------------------------------
{
  const stripe = [{ through: 'stripe' as const, method: 'card' as const, in_app: true, amount_sgd: 10 }]
  const paid = { kind: 'merch' as const, type: 'merch' as const, listPriceSgd: '10.00', paidSgd: '10.00', paidThrough: stripe }
  const body = cells(
    financeCsv(
      summarizeFinance([
        ev({ ...paid, stripeFee: { sgd: 0.84, missing: 0 } }),
        ev({ ...paid, stripeFee: { sgd: null, missing: 1 } }),
        ev({ kind: 'merch', type: 'merch', listPriceSgd: '10.00', paidSgd: '10.00' }),
      ]),
    ),
  )
  assert.deepStrictEqual(body.map(l => [l['Amount through Stripe'], l['Stripe fee']]), [['10', '0.84'], ['10', 'Not recorded'], ['0', '']])
}

// -- a quote in a variant is doubled, not left to break the field ------------
{
  const csv = financeCsv(
    summarizeFinance([ev({ kind: 'merch', type: 'merch', variant: 'The "Grip" Mat', listPriceSgd: '45.00', paidSgd: '45.00' })]),
  )
  assert.ok(lines(csv)[1]?.includes('"The ""Grip"" Mat"'), lines(csv)[1])
}

// -- no Location is spelled out, never left blank ----------------------------
// A blank Location cell reads as "we forgot"; the whole point of the bucket is
// that the gap is stated.
{
  const csv = financeCsv(
    summarizeFinance([
      ev({ kind: 'purchase', listPriceSgd: '100.00', paidSgd: '100.00' }),
      ev({
        kind: 'purchase',
        id: 'y',
        listPriceSgd: '100.00',
        paidSgd: '100.00',
        locationId: 'loc-1',
        locationName: 'Parkside Studio',
      }),
    ]),
  )
  const body = lines(csv).slice(1)
  assert.ok(body.some(l => l.includes(',No location,')))
  assert.ok(body.some(l => l.includes('Parkside Studio')))
}

// -- a name typed as a formula stays text; a negative amount stays a number --
// A member names themselves, and their name must not run on the bookkeeper's
// machine. A Refund's figure is the studio's own, and must still add up.
{
  const csv = financeCsv(
    summarizeFinance([
      ev({ kind: 'refund', type: 'refund', party: '=HYPERLINK("http://x.test")', variant: '+Mat', paidSgd: '-45.00' }),
    ]),
  )
  const row = lines(csv)[1]
  assert.ok(row?.includes(`"'=HYPERLINK(""http://x.test"")"`), row)
  assert.ok(row?.includes(",'+Mat,"), row)
  assert.ok(row?.includes(',-45,'), row)
}

// -- the export is exactly the rows it was given, in the same order ----------
{
  const summary = summarizeFinance([
    ev({ kind: 'purchase', id: 'a', occurredAt: at('2026-06-01T00:00:00.000Z'), listPriceSgd: '1.00', paidSgd: '1.00' }),
    ev({ kind: 'purchase', id: 'b', occurredAt: at('2026-06-20T00:00:00.000Z'), listPriceSgd: '1.00', paidSgd: '1.00' }),
  ])
  const body = lines(financeCsv(summary)).slice(1)
  assert.strictEqual(body.length, summary.rows.length)
  assert.ok(body[0]?.startsWith('2026-06-20'), 'newest first, same as the table')
}

// -- an empty period still exports its header --------------------------------
{
  const csv = financeCsv(summarizeFinance([]))
  assert.strictEqual(lines(csv).length, 1)
}

// -- date and time are on the studio's own clock ------------------------------
{
  // 00:30 on 12 August in Sydney is 22:30 on the 11th in Singapore
  const summary = summarizeFinance([
    ev({ kind: 'purchase', occurredAt: at('2026-08-11T14:30:00.000Z'), listPriceSgd: '1.00', paidSgd: '1.00' }),
  ])
  assert.ok(lines(financeCsvIn(summary, 'Australia/Sydney'))[1]?.startsWith('2026-08-12,00:30,'))
  assert.ok(lines(financeCsvIn(summary, 'Asia/Singapore'))[1]?.startsWith('2026-08-11,22:30,'))
}

console.log('finance/csv.test.ts ok')
