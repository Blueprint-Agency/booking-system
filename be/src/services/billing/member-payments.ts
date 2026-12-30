import { and, desc, eq, inArray, notInArray, type SQL } from 'drizzle-orm'
import { db } from '../../db'
import { purchases, receipts, stripePayments } from '../../db/schema/ledger'
import { toSgd } from '../../shared/money'
import { disputeOpen, refundInFlight } from './balance'
import { partRefundedCents } from './part-refunds'
import { heldPaymentsFor, isSaleKind, lessParts, SALE_KINDS } from './refunds'

/**
 * A member's payments through the payment provider, newest first — the
 * "Payments" list on the portal's customer detail page.
 *
 * Only money that went through the provider has a row here. A package given
 * free, a $0 trial pass, and a package brought over from another system when a
 * studio migrated carry no payment: what was paid for those lives on the
 * package itself (`amount_paid_sgd`), and the page shows it there.
 */
export interface MemberPaymentView {
  id: string
  /** What the Purchase was for, frozen at checkout. */
  itemName: string
  kind: (typeof stripePayments.$inferSelect)['kind']
  amountSgd: string
  status: (typeof stripePayments.$inferSelect)['status']
  /** The sale it is part of: open (part-paid), paid, refunded, abandoned. */
  purchaseStatus: (typeof purchases.$inferSelect)['status']
  /**
   * The studio's Receipt for the Purchase this paid towards: null until
   * the Purchase is paid in full, and for a sale made before Receipts existed.
   */
  receiptId: string | null
  /** The provider's own receipt for this one charge. Kept for now; the portal links to `receiptId`. */
  receiptUrl: string | null
  refundedAt: Date | null
  /**
   * A Refund has been asked of the provider and has not landed. The
   * status still says `succeeded` until `charge.refunded` arrives, and a row
   * reading "Paid" beside a Refund the admin has just issued reads as a failure.
   */
  refundProcessing: boolean
  /** What went back in Part Refunds; null when none did. */
  partRefundedSgd: string | null
  /** The member's bank's Dispute over it, or null. One the studio won is null: nothing came of it. */
  dispute: 'open' | 'lost' | null
  /** The Refund of the sale it paid for, offered here only when it can be issued from nowhere else. */
  saleRefund: SaleRefund | null
  createdAt: Date
}

/** What the Refund dialog says about Merch, a corporate package or an Add-On bought on its own. */
export interface SaleRefund {
  purchaseId: string
  purchaseKind: (typeof purchases.$inferSelect)['kind']
  amountSgd: string
  paymentCount: number
  /** The admin has to give the money back themselves — see `HeldPayments`. */
  byHand: boolean
}

const MEMBER_PAYMENTS_LIMIT = 50

const paymentRows = (where: SQL | undefined) =>
  db
    .select({
      id: stripePayments.id,
      kind: stripePayments.kind,
      amountSgd: stripePayments.amountSgd,
      status: stripePayments.status,
      receiptUrl: stripePayments.receiptUrl,
      refundedAt: stripePayments.refundedAt,
      refundRequestedAt: stripePayments.refundRequestedAt,
      partRefunds: stripePayments.partRefunds,
      disputeStatus: stripePayments.disputeStatus,
      createdAt: stripePayments.createdAt,
      metadata: purchases.metadata,
      purchaseId: purchases.id,
      purchaseKind: purchases.kind,
      purchaseStatus: purchases.status,
      purchasePaidSgd: purchases.amountPaidSgd,
      receiptId: receipts.id,
    })
    .from(stripePayments)
    .innerJoin(purchases, eq(purchases.id, stripePayments.purchaseId))
    .leftJoin(receipts, and(eq(receipts.tenantId, stripePayments.tenantId), eq(receipts.purchaseId, purchases.id)))
    .where(where)
    .orderBy(desc(stripePayments.createdAt))

export async function listMemberPayments(
  tenantId: string,
  clientId: string,
  limit = MEMBER_PAYMENTS_LIMIT,
): Promise<MemberPaymentView[]> {
  const mine = and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.clientId, clientId))
  const newest = await paymentRows(mine).limit(limit)
  // A sale refunded only from this list is always on it, however long ago it was.
  const older =
    newest.length < limit
      ? []
      : await paymentRows(
          and(
            mine,
            inArray(purchases.kind, [...SALE_KINDS]),
            eq(purchases.status, 'paid'),
            notInArray(stripePayments.id, newest.map(r => r.id)),
          ),
        )
  const rows = [...newest, ...older]
  // A refunded one too, while it holds money: its refund failed, and is to be made again.
  const sales = rows.filter(r => isSaleKind(r.purchaseKind) && ['paid', 'refunded'].includes(r.purchaseStatus))
  const held = await heldPaymentsFor(tenantId, sales.map(r => r.purchaseId))
  // One Refund returns the whole Purchase, so a sale paid two ways offers it once.
  const offered = new Set<string>()
  const saleRefundOf = (r: (typeof rows)[number]): SaleRefund | null => {
    const h = held.get(r.purchaseId)
    if (!h || h.count === 0 || h.progress === 'processing' || offered.has(r.purchaseId)) return null
    offered.add(r.purchaseId)
    return {
      purchaseId: r.purchaseId,
      purchaseKind: r.purchaseKind,
      amountSgd: lessParts(r.purchasePaidSgd, h),
      paymentCount: h.count,
      byHand: h.byHand,
    }
  }

  return rows.map(r => ({
    id: r.id,
    itemName: (r.metadata as Record<string, string> | null)?.item_name || 'Purchase',
    kind: r.kind,
    amountSgd: r.amountSgd,
    status: r.status,
    purchaseStatus: r.purchaseStatus,
    receiptId: r.receiptId,
    receiptUrl: r.receiptUrl,
    refundedAt: r.refundedAt,
    refundProcessing:
      refundInFlight(r.refundRequestedAt) && (r.status === 'succeeded' || r.status === 'pending'),
    partRefundedSgd: r.partRefunds.length > 0 ? toSgd(partRefundedCents(r.partRefunds)) : null,
    dispute: disputeOpen(r.disputeStatus) ? 'open' : r.disputeStatus === 'lost' ? 'lost' : null,
    saleRefund: saleRefundOf(r),
    createdAt: r.createdAt,
  }))
}
