/**
 * The CSV export: the rows the Report shows for the same filters, in the same
 * order, with what an accountant needs beside them.
 *
 * Not a second query and not a second shape: the file a bookkeeper opens and
 * the table an admin was looking at come out of one read, so they cannot
 * describe different periods. Its Amount column adds up to what came in less
 * what went out, and that less the Stripe fee column is Profit.
 */
import { zoneFormat } from '../../lib/studio-time'
import { csvCell } from '../../shared/csv'
import { tenantTimezone } from '../tenants/tenants'
import { itemOf, paidWhereLabel, paidWithLabel, staffOf, typeLabel } from './labels'
import { getLedger, type LedgerFilter } from './ledger'
import { receiptsOf, recordedByOf } from './receipts'
import { amountOf } from './sort'
import { toCents, type FinanceLine, type FinanceSummary } from './totals'

// Date and time are split into two columns, both on the studio's clock: a
// spreadsheet sorts and groups them, which it cannot do with one ISO instant in UTC.
const studioDate = (timezone: string) =>
  zoneFormat(timezone, 'en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' })
const studioTime = (timezone: string) =>
  zoneFormat(timezone, 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })

/** What the rows do not carry themselves. */
interface Beside {
  receiptNumber: (r: FinanceLine) => string | null
  recordedBy: (r: FinanceLine) => string | null
}

/** How much of a row was paid one way; blank where none of it was paid at all. */
const through = (r: FinanceLine, side: 'stripe' | 'not_stripe') =>
  r.paid_through.length === 0
    ? null
    : r.paid_through.reduce((cents, s) => (s.through === side ? cents + toCents(s.amount_sgd) : cents), 0) / 100

export function financeCsv(
  summary: Pick<FinanceSummary, 'rows'>,
  timezone: string,
  { receiptNumber, recordedBy }: Beside = { receiptNumber: () => null, recordedBy: () => null },
): string {
  const dateOn = studioDate(timezone)
  const timeOn = studioTime(timezone)
  const columns: [string, (r: FinanceLine) => string | number | null][] = [
    ['Date', r => dateOn.format(new Date(r.occurred_at))],
    ['Time', r => timeOn.format(new Date(r.occurred_at))],
    ['Receipt no.', receiptNumber],
    ['Customer', r => (r.pay_kind === null ? r.user_name : null)],
    ['Item', itemOf],
    ['Type', typeLabel],
    ['Location', r => (r.unattributed ? 'No location' : r.location_name)],
    ['Entity', r => r.entity_name ?? 'No entity'],
    ['Paid with', paidWithLabel],
    ['Paid in the app or outside', paidWhereLabel],
    ['Amount through Stripe', r => through(r, 'stripe')],
    ['Amount not through Stripe', r => through(r, 'not_stripe')],
    ['List price', r => r.list_price_sgd],
    ['Discount', r => r.discount_sgd],
    ['Promo code', r => r.promo_code],
    // Money in is above zero and money out below it, so the column adds up. A
    // session with no amount yet says so, and a spreadsheet's sum passes it by.
    ['Amount', r => (r.unpriced ? 'Not set' : amountOf(r))],
    ['Stripe fee', r => r.stripe_fee_sgd ?? (r.stripe_fees_missing > 0 ? 'Not recorded' : null)],
    ['Staff', staffOf],
    ['Refunded', r => (r.refunded ? 'yes' : '')],
    // A gift is S$0 against a real List Price, which in a spreadsheet looks the
    // same as a sale discounted to nothing.
    ['Free', r => (r.complimentary ? 'yes' : '')],
    ['Recorded by', recordedBy],
  ]
  return [
    columns.map(([heading]) => csvCell(heading)).join(','),
    ...summary.rows.map(r => columns.map(([, cell]) => csvCell(cell(r))).join(',')),
  ].join('\r\n')
}

/** The file for a filter, read afresh. */
export async function exportLedger(tenantId: string, filter: LedgerFilter): Promise<string> {
  const summary = await getLedger(tenantId, filter)
  const [timezone, receiptOf, recordedBy] = await Promise.all([
    tenantTimezone(tenantId),
    receiptsOf(tenantId, summary.rows),
    recordedByOf(tenantId, summary.rows),
  ])
  return financeCsv(summary, timezone, { receiptNumber: r => receiptOf(r)?.number ?? null, recordedBy })
}
