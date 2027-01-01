import { and, desc, eq, inArray, notInArray, type SQL } from 'drizzle-orm'
import { db } from '../../db'
import { merchOrders } from '../../db/schema/catalog'
import { purchases, receipts, stripePayments } from '../../db/schema/ledger'
import { toSgd } from '../../shared/money'
import { disputeOpen, refundInFlight } from './balance'
import { isGift } from './gift-sale'
import { partRefundedCents } from './part-refunds'
import type { SaleRef } from './sale-processor'
import { heldPaymentsFor, isSaleKind, lessParts, SALE_KINDS } from './refunds'

/**
 * A member's payments, through the payment provider or taken by the studio,
 * newest first — the "Payments" list on the portal's customer detail page.
 *
 * A package given free, a $0 trial pass, and a package brought over from another
 * system when a studio migrated carry no payment: what was paid for those lives
 * on the package itself (`amount_paid_sgd`), and the page shows it there. Merch
 * staff gave free has no package or place of its own, so it is listed here too,
 * off its sale: this is where it is taken back.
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
  /** The sale it paid for, by the row that says who processed it. Null until there is one: an open or abandoned Purchase sold nothing. */
  sale: SaleRef | null
  createdAt: Date
  /** Merch staff gave free (`giftedMerch`): nothing was paid, and `status` is `refunded` once taken back. */
  gift: boolean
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

  const paid = rows.map((r): MemberPaymentView => ({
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
    sale: ['paid', 'refunded'].includes(r.purchaseStatus) ? { of: 'purchase', id: r.purchaseId } : null,
    createdAt: r.createdAt,
    gift: false,
  }))
  const gifts = await giftedMerch(tenantId, clientId)
  return [...paid, ...gifts].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/** All of them, however old, as a sale refunded only from this list is. */
async function giftedMerch(tenantId: string, clientId: string): Promise<MemberPaymentView[]> {
  const rows = await db
    .select({
      id: purchases.id,
      itemName: merchOrders.title,
      status: purchases.status,
      receiptId: receipts.id,
      takenBackAt: receipts.refundedAt,
      createdAt: merchOrders.createdAt,
    })
    .from(merchOrders)
    // A gift's order has its Purchase's id (`catalog/merch-staff-sale.ts`).
    .innerJoin(purchases, and(eq(purchases.tenantId, merchOrders.tenantId), eq(purchases.id, merchOrders.id)))
    .leftJoin(receipts, and(eq(receipts.tenantId, purchases.tenantId), eq(receipts.purchaseId, purchases.id)))
    .where(and(eq(merchOrders.tenantId, tenantId), eq(merchOrders.clientId, clientId), isGift))

  return rows.map(r => ({
    id: r.id,
    itemName: r.itemName,
    kind: 'merch',
    amountSgd: '0.00',
    status: r.status === 'refunded' ? 'refunded' : 'succeeded',
    purchaseStatus: r.status,
    receiptId: r.receiptId,
    receiptUrl: null,
    refundedAt: r.takenBackAt,
    refundProcessing: false,
    partRefundedSgd: null,
    dispute: null,
    saleRefund:
      r.status === 'paid'
        ? { purchaseId: r.id, purchaseKind: 'merch', amountSgd: '0.00', paymentCount: 0, byHand: false }
        : null,
    sale: { of: 'purchase', id: r.id },
    createdAt: r.createdAt,
    gift: true,
  }))
}
