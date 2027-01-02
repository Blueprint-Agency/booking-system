/**
 * The order of the ledger's rows. Decided here and nowhere else, so the list on
 * screen and the file exported from it stand in the same order. Pure.
 */
import { itemOf, staffOf, typeLabel } from './labels'
import { toCents } from './totals'
import type { FinanceLine } from './totals'

export const LEDGER_SORTS = ['date', 'customer', 'item', 'type', 'method', 'conducted_by', 'amount'] as const

export interface LedgerSort {
  by: (typeof LEDGER_SORTS)[number]
  /** Latest, last or largest first. */
  down: boolean
}

/** What a row did to the studio's money: a sale in, a Refund or pay out. Null where pay is not set, and on a lone fee. */
export const amountOf = (r: Pick<FinanceLine, 'pay_kind' | 'pay_sgd' | 'paid_sgd'>): number | null =>
  r.pay_kind !== null ? (r.pay_sgd === null ? null : 0 - r.pay_sgd) : r.paid_sgd

const VALUE: Record<LedgerSort['by'], (r: FinanceLine) => string | number | null> = {
  date: r => Date.parse(r.occurred_at),
  // An instructor is no customer: their rows have none.
  customer: r => (r.pay_kind === null ? r.user_name : null),
  item: itemOf,
  type: typeLabel,
  method: r => r.method_label,
  // The Staff column, by the name the API has always had for it.
  conducted_by: staffOf,
  amount: r => {
    const amount = amountOf(r)
    return amount === null ? null : toCents(amount)
  },
}

/** Rows with nothing in the column come last either way up. Ties keep the order they came in, which is newest first. */
export function sortLines(rows: readonly FinanceLine[], { by, down }: LedgerSort): FinanceLine[] {
  const value = VALUE[by]
  const sign = down ? -1 : 1
  return rows
    .map(row => ({ row, at: value(row) }))
    .sort((a, b) => {
      if (a.at === null || b.at === null) return Number(a.at === null) - Number(b.at === null)
      if (typeof a.at === 'number' && typeof b.at === 'number') return sign * (a.at - b.at)
      return sign * String(a.at).localeCompare(String(b.at), 'en', { sensitivity: 'base', numeric: true })
    })
    .map(({ row }) => row)
}
