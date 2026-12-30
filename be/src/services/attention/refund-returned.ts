import { and, eq } from 'drizzle-orm'
import { stripePayments } from '../../db/schema/ledger'
import {
  countReturnedToStudio,
  listReturnedToStudio,
  MONEY_CAME_BACK,
  type ReturnedToStudio,
} from '../billing/failed-refunds'
import { notDismissed } from './dismissed-subjects'
import { formatMoney, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * Money that had gone back to a customer and is with the studio again: a refund
 * their bank could not take, or a dispute lost and then won. Whatever they bought
 * ended when it went, so somebody has to settle it with them. It goes once the
 * payment is refunded again, or an Admin says it is settled: returned some other
 * way, or a package given instead. Admins only; money is the studio's.
 */
const itemFor = (r: ReturnedToStudio): ProviderItem => ({
  subjectId: r.paymentId,
  location: null,
  occurredAt: new Date(r.last.reversed_at),
  title: r.last.reason === 'refund_failed' ? 'Refund failed' : 'Dispute won after all',
  detail: joinParts(
    r.clientName ?? 'Deleted customer',
    formatMoney(r.last.amount_sgd),
    r.last.reason === 'refund_failed' ? 'return it another way' : 'what they bought has already ended',
  ),
  href: r.clientId && `/admin/customers/${r.clientId}?purchase=${r.purchaseId}`,
})

const undismissed = (ctx: AttentionContext) => notDismissed(ctx.tenantId, MONEY_CAME_BACK, stripePayments.id)

export const refundReturnedToStudio: AttentionProvider = {
  kind: MONEY_CAME_BACK,
  group: 'payments_refunds',
  dismissLabel: 'Settled',
  showsAge: true,
  appliesTo: ctx => ctx.role === 'admin',
  isOpen: async (ctx, subjectId) =>
    (await countReturnedToStudio(ctx.tenantId, and(undismissed(ctx), eq(stripePayments.id, subjectId))!)) > 0,
  count: ctx => countReturnedToStudio(ctx.tenantId, undismissed(ctx)),
  list: async (ctx, limit) => (await listReturnedToStudio(ctx.tenantId, undismissed(ctx), limit)).map(itemFor),
  seeAllHref: () => null,
}
