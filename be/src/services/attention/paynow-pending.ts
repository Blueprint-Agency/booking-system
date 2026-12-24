import { countPendingPaynowPayments, listPendingPaynowPayments } from '../paynow/payments'
import { formatMoney, joinParts } from './format'
import type { AttentionProvider, ProviderItem } from './types'

const PAGE = '/admin/paynow'

/**
 * A member says they paid by PayNow and is waiting for what they bought. Not
 * dismissable: it leaves when staff confirm it or mark it as not received.
 */
export const paynowPending: AttentionProvider = {
  kind: 'paynow_pending',
  group: 'payments_refunds',
  badge: 'paynow',
  showsAge: true,
  appliesTo: ctx => ctx.role === 'admin',
  count: ctx => countPendingPaynowPayments(ctx.tenantId),
  list: async (ctx, limit) =>
    (await listPendingPaynowPayments(ctx.tenantId, { limit })).map(
      (p): ProviderItem => ({
        subjectId: p.id,
        location: null,
        occurredAt: p.submittedAt ?? p.createdAt,
        title: `PayNow to confirm: ${p.clientName}`,
        detail: joinParts(formatMoney(p.amountSgd), p.itemName),
        href: `${PAGE}?payment=${p.id}`,
      }),
    ),
  seeAllHref: () => PAGE,
  seeAllLabel: 'PayNow',
}
