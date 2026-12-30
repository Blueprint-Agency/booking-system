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
import { moneyFlow, summarizeLines, type FinanceLine, type FinanceSummary } from './totals'

/**
 * One side of the money. `sales` is what Gross adds up, so a Complimentary
 * Package (listed, never sold) is not in it; `discounted` is the sales money
 * came off; `pay` is Instructor Pay and Manual Entries.
 */
export const LEDGER_SIDES = ['sales', 'discounted', 'refunds', 'pay'] as const
type LedgerSide = (typeof LEDGER_SIDES)[number]

const isSale = (r: FinanceLine) => isMoneyIn(r.kind) && !r.complimentary

const onSide: Record<LedgerSide, (r: FinanceLine) => boolean> = {
  sales: isSale,
  discounted: r => isSale(r) && (r.discount_sgd ?? 0) > 0,
  refunds: r => r.kind === 'refund',
  pay: r => r.kind === 'instructor_pay' || r.kind === 'manual',
}

/** Case-insensitive, over the person and what the row was for ("Bundle of 10", a class's name, what a Refund was of). */
const says = (needle: string) => (r: FinanceLine) =>
  [r.user_name, r.variant, r.refund_of].some(text => text?.toLowerCase().includes(needle))

export type LedgerFilter = FinanceFilter & { side?: LedgerSide }

export async function getLedger(tenantId: string, { side, q, ...filter }: LedgerFilter): Promise<FinanceSummary> {
  const all = await getFinance(tenantId, filter)
  const needle = q?.trim().toLowerCase()
  if (!side && !needle) return all
  return summarizeLines(all.rows.filter(r => (!side || onSide[side](r)) && (!needle || says(needle)(r))))
}

/** The screen's answer: the rows and figures, what came in and went out, and which rows' pay was edited. */
export async function readLedger(tenantId: string, filter: LedgerFilter) {
  const summary = await getLedger(tenantId, filter)
  const payRows = filter.side === 'pay' ? summary.rows : []
  return {
    ...summary,
    ...moneyFlow(summary),
    edited_pay: await editedPay(
      tenantId,
      payRows.flatMap(r => (r.pay_kind ? [{ kind: r.pay_kind, id: r.id, instructorId: r.instructor_id }] : [])),
    ),
  }
}
