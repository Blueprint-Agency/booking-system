/**
 * The ledger as the Finance screen asks for it: `getFinance`, narrowed to one
 * side of the money and searched by what was bought as well as by who.
 *
 * Both narrow the rows `getFinance` returned and total what is left with the
 * same arithmetic (`summarizeLines`), so the list, its In and Out figures and
 * the CSV are one read and cannot disagree.
 */
import { editedPay } from '../payroll/history'
import { isMoneyIn } from './events'
import { getFinance, type FinanceFilter } from './list'
import { saleCategoryOf, type SaleCategory } from './overview'
import { sharesPaid, type PaidThrough } from './paid-through'
import { cardOutside } from './card-outside'
import { receiptsOf } from './receipts'
import { sortLines, type LedgerSort } from './sort'
import { flowOfShares, moneyFlow, summarizeLines, type FinanceLine, type FinanceSummary } from './totals'

/**
 * One side of the money. `sales` is what Gross adds up, so a Complimentary
 * Package (listed, never sold) is not in it; `discounted` is the sales money
 * came off; `pay` is Instructor Pay and Manual Entries, and `customers` is every
 * other row: what was sold, given free and refunded.
 */
export const LEDGER_SIDES = ['customers', 'sales', 'discounted', 'refunds', 'pay'] as const
type LedgerSide = (typeof LEDGER_SIDES)[number]

const isSale = (r: FinanceLine) => isMoneyIn(r.kind) && !r.complimentary
const isPay = (r: FinanceLine) => r.kind === 'instructor_pay' || r.kind === 'manual'

const onSide: Record<LedgerSide, (r: FinanceLine) => boolean> = {
  customers: r => !isPay(r),
  sales: isSale,
  discounted: r => isSale(r) && (r.discount_sgd ?? 0) > 0,
  refunds: r => r.kind === 'refund',
  pay: isPay,
}

/**
 * Stripe kept something of it, recorded or not. A row can have a fee and no
 * amount (a sale corrected to nothing, a payment given back before its sale),
 * and is among what went through Stripe, or the fees would not add up.
 */
const hasFee = (r: FinanceLine) => r.stripe_fee_sgd !== null || r.stripe_fees_missing > 0

/** Whether a row's fee belongs to what was asked for. One method's is the whole row's: a fee is not kept by method. */
const feeCounts = (r: FinanceLine, { through, methods }: { through: PaidThrough; methods?: LedgerFilter['methods'] }) =>
  (through === 'stripe' || through === 'in_app') &&
  (methods?.length ? sharesPaid(r, { through, methods }).some(s => s.through === 'stripe') : hasFee(r))

/** Case-insensitive, over the person and what the row was for ("Bundle of 10", a class's name, what a Refund was of). */
const says = (needle: string) => (r: FinanceLine) =>
  [r.user_name, r.variant, r.refund_of].some(text => text?.toLowerCase().includes(needle))

/**
 * `through` narrows to the rows any money of which came through Stripe or did
 * not, or was paid in the app or outside it. With `methods`, one payment has to answer both: a sale paid by card
 * through Stripe and by PayNow to the studio is no card payment outside Stripe.
 */
export type LedgerFilter = FinanceFilter & {
  side?: LedgerSide
  through?: PaidThrough
  /** What was sold, as the summary groups it. Instructor Pay drops out. */
  category?: SaleCategory
  /** Newest first when left out. */
  sort?: LedgerSort
}

export async function getLedger(
  tenantId: string,
  { side, q, through, methods, category, sort, ...filter }: LedgerFilter,
): Promise<FinanceSummary> {
  const all = await getFinance(tenantId, through ? filter : { ...filter, methods })
  const needle = q?.trim().toLowerCase()
  const rows = all.rows.filter(
    r =>
      (!side || onSide[side](r)) &&
      (!category || saleCategoryOf(r) === category) &&
      (!needle || says(needle)(r)) &&
      (!through || sharesPaid(r, { through, methods }).length > 0 || feeCounts(r, { through, methods })),
  )
  return summarizeLines(sort ? sortLines(rows, sort) : rows)
}

/**
 * The screen's answer: the rows and figures, what came in and went out, and which rows' pay was edited.
 *
 * With `first`, only that many rows from the top are sent, and how many there
 * are in all: a year is some twenty thousand, and a page shows twenty-five.
 * Every figure is over all of them either way.
 */
export async function readLedger(tenantId: string, filter: LedgerFilter, first?: number) {
  const summary = await getLedger(tenantId, filter)
  const { through, methods } = filter
  const rows = first === undefined ? summary.rows : summary.rows.slice(0, first)
  const [receipts, card_outside, edited_pay] = await Promise.all([
    receiptsOf(tenantId, rows),
    cardOutside(tenantId),
    editedPay(
      tenantId,
      rows.flatMap(r => (r.pay_kind ? [{ kind: r.pay_kind, id: r.id, instructorId: r.instructor_id }] : [])),
    ),
  ])
  return {
    ...summary,
    rows: rows.map(r => ({ ...r, receipt: receipts(r) })),
    ...(first === undefined
      ? {}
      : {
          row_count: summary.rows.length,
          /** What is among all the rows, sent or not: the screen names a figure only where there is something behind it. */
          lists: { sales: summary.rows.some(r => !isPay(r) && r.kind !== 'fee'), pay: summary.rows.some(isPay) },
        }),
    ...(through
      ? flowOfShares(summary.rows, r => sharesPaid(r, { through, methods }), summary.rows.filter(r => feeCounts(r, { through, methods })))
      : moneyFlow(summary)),
    card_outside,
    edited_pay,
  }
}
