import { countDisputesToAnswer, listDisputesToAnswer, type DisputeToAnswer } from '../billing/disputes'
import { formatDue, formatMoney, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * A member's bank wants a card payment back and the studio has not answered. It
 * can only be answered in Stripe, before the bank's deadline, and not answering
 * loses the money. It goes once Stripe has the studio's answer, or it is decided.
 * Admins only; money is the studio's, not a location's.
 */
const itemFor = (ctx: AttentionContext, d: DisputeToAnswer): ProviderItem => ({
  subjectId: d.paymentId,
  location: null,
  occurredAt: d.disputedAt,
  deadlineAt: d.dueAt,
  title: 'Card payment disputed',
  detail: joinParts(
    d.clientName ?? 'Deleted customer',
    formatMoney(d.amountSgd),
    d.dueAt && `answer in Stripe by ${formatDue(d.dueAt, ctx.timezone, ctx.now)}`,
  ),
  href: d.clientId && `/admin/customers/${d.clientId}`,
})

export const paymentDisputed: AttentionProvider = {
  kind: 'payment_disputed',
  group: 'payments_refunds',
  appliesTo: ctx => ctx.role === 'admin',
  count: ctx => countDisputesToAnswer(ctx.tenantId),
  list: async (ctx, limit) => (await listDisputesToAnswer(ctx.tenantId, limit)).map(d => itemFor(ctx, d)),
  seeAllHref: () => null,
}
