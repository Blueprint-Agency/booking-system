/**
 * A ledger row in the words staff read: what the export writes, and what the
 * list is sorted by. The portal's own labels (`fe-portal/src/lib/finance.ts`)
 * say the same.
 */
import type { MoneyEventType } from './events'
import type { FinanceLine } from './totals'

const TYPE: Record<MoneyEventType, string> = {
  credit: 'Credit',
  unlimited: 'Unlimited',
  trial: 'Trial',
  pt_package: 'PT Package',
  addon: 'Add-on',
  workshop: 'Workshop',
  corporate: 'Corporate',
  merch: 'Merch',
  refund: 'Refund',
  stripe_fee: 'Stripe fee',
  class: 'Class pay',
  pt_session: 'PT session pay',
  manual: 'Extra pay',
}

/** A Workshop is a ticket sold and an instructor paid, and an entry below zero takes pay back. */
export function typeLabel(r: Pick<FinanceLine, 'type' | 'pay_kind' | 'pay_sgd'>): string {
  if (r.pay_kind === 'workshop') return 'Workshop pay'
  if (r.pay_kind === 'manual' && (r.pay_sgd ?? 0) < 0) return 'Deduction'
  return TYPE[r.type]
}

/** What was sold or taught; on a Refund, what it gave back. */
export const itemOf = (r: Pick<FinanceLine, 'variant' | 'refund_of'>): string | null =>
  [r.variant, r.refund_of].filter(Boolean).join(', ') || null

const WHERE = { in_app: 'In the app', outside: 'Outside the app', both: 'In the app and outside' } as const
/** Where the customer paid. Null where nothing was paid. */
export const paidWhereLabel = (r: Pick<FinanceLine, 'paid_where'>): string | null => r.paid_where && WHERE[r.paid_where]

/** What it was paid with. Words where money was taken and nobody wrote down how. */
export const paidWithLabel = (r: Pick<FinanceLine, 'method_label' | 'paid_through'>): string | null =>
  r.method_label ?? (r.paid_through.length > 0 ? 'Not recorded' : null)

/** Who it is down to: whoever sold it, and on Instructor Pay the instructor. A customer's own is not their name again. */
export const staffOf = (r: Pick<FinanceLine, 'processed_by' | 'instructor_name'>): string | null =>
  r.processed_by ? (r.processed_by.by === 'customer' ? 'Self-purchase' : r.processed_by.name) : r.instructor_name
