import { and, desc, eq, inArray, isNull, notExists, notInArray, sql, type SQL } from 'drizzle-orm'
import { db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { merchOrders } from '../../db/schema/catalog'
import { purchases, receipts, stripePayments } from '../../db/schema/ledger'
import { corporatePackages } from '../../db/schema/packages'
import { workshops } from '../../db/schema/schedule'
import { toCents, toSgd } from '../../shared/money'
import { disputeOpen, refundInFlight } from './balance'
import { isGift } from './gift-sale'
import { partRefundedCents } from './part-refunds'
import { heldPaymentsFor, isSaleKind, lessParts, SALE_KINDS, workshopPurchaseListed } from './refunds'
import { orderStaffSale, saleRef, type SaleRef } from './sale-processor'

/**
 * A member's payments, through the payment provider or taken by the studio,
 * newest first — the "Payments" list on the portal's customer detail page.
 *
 * A package given free, a $0 trial pass, and a package brought over from another
 * system when a studio migrated carry no payment: what was paid for those lives
 * on the package itself (`amount_paid_sgd`), and the page shows it there. Merch
 * staff gave free has no package or place of its own, so it is listed here too,
 * off its sale: this is where it is taken back. So is every other sale Finance
 * lists that would be nowhere on the page (`historyOnly`).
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
  /** A free item, place or corporate package the member took themselves: nothing was paid, and nobody gave it. */
  free: boolean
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
  // A sale that may be nowhere else on the page is always on this list, however
  // long ago it was: to be refunded from it, or to correct who processed it. A
  // package has its own row whatever became of it.
  const older =
    newest.length < limit
      ? []
      : await paymentRows(
          and(
            mine,
            inArray(purchases.kind, [...SALE_KINDS, 'workshop']),
            inArray(purchases.status, ['paid', 'refunded']),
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
    free: false,
    gift: false,
  }))
  const [gifts, free, places, corporate] = await Promise.all([
    giftedMerch(tenantId, clientId),
    freeMerch(tenantId, clientId),
    endedPlaces(tenantId, clientId),
    freeCorporate(tenantId, clientId),
  ])
  return [...paid, ...gifts, ...free, ...places, ...corporate].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/**
 * A sale that Finance lists and nothing else on the customer's page would: no
 * payment stands for it, and it is no package or workshop purchase there. Here
 * to be read and to have who processed it corrected. There is nothing to refund.
 */
const historyOnly = (
  row: Pick<MemberPaymentView, 'id' | 'itemName' | 'kind' | 'amountSgd' | 'sale' | 'createdAt'> & Partial<MemberPaymentView>,
): MemberPaymentView => ({
  status: 'succeeded',
  purchaseStatus: 'paid',
  receiptId: null,
  receiptUrl: null,
  refundedAt: null,
  refundProcessing: false,
  partRefundedSgd: null,
  dispute: null,
  saleRefund: null,
  gift: false,
  free: !row.gift && toCents(row.amountSgd) === 0,
  ...row,
})

/** Free items the member ordered themselves: an order with no payment, and no Purchase of its own id as a Staff Sale's has. */
async function freeMerch(tenantId: string, clientId: string): Promise<MemberPaymentView[]> {
  const rows = await db
    .select({ id: merchOrders.id, itemName: merchOrders.title, amountSgd: merchOrders.amountSgd, createdAt: merchOrders.createdAt })
    .from(merchOrders)
    .leftJoin(purchases, orderStaffSale)
    .where(
      and(
        eq(merchOrders.tenantId, tenantId),
        eq(merchOrders.clientId, clientId),
        isNull(merchOrders.stripePaymentIntentId),
        isNull(purchases.id),
      ),
    )
  return rows.map(r => historyOnly({ ...r, kind: 'merch', sale: { of: 'order', id: r.id } }))
}

/**
 * Workshop places that are over and that no payment here stands for: one brought
 * over and since refunded, a gift taken back, a free one cancelled. What is left
 * once `listWorkshopPurchases` has listed its own.
 */
async function endedPlaces(tenantId: string, clientId: string): Promise<MemberPaymentView[]> {
  const rows = await db
    .select({
      id: bookings.id,
      itemName: workshops.name,
      amountSgd: bookings.amountPaidSgd,
      createdAt: bookings.bookedAt,
      purchaseId: bookings.purchaseId,
      purchaseStatus: purchases.status,
      refundedAt: purchases.refundedAt,
      receiptId: receipts.id,
      receiptRefundedAt: receipts.refundedAt,
      gift: isGift,
    })
    .from(bookings)
    .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
    .leftJoin(purchases, eq(purchases.id, bookings.purchaseId))
    .leftJoin(receipts, and(eq(receipts.tenantId, purchases.tenantId), eq(receipts.purchaseId, purchases.id)))
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.clientId, clientId),
        eq(bookings.kind, 'workshop'),
        sql`(${workshopPurchaseListed()}) is not true`,
        notExists(
          db
            .select({ id: stripePayments.id })
            .from(stripePayments)
            .where(and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.purchaseId, bookings.purchaseId))),
        ),
      ),
    )
  return rows.map(({ purchaseId, purchaseStatus, receiptRefundedAt, ...r }) =>
    historyOnly({
      ...r,
      kind: 'workshop',
      amountSgd: r.amountSgd ?? '0.00',
      status: purchaseStatus === 'refunded' ? 'refunded' : 'succeeded',
      purchaseStatus: purchaseStatus ?? 'paid',
      // A gift's Purchase has no date of its own: nothing was given back.
      refundedAt: r.refundedAt ?? receiptRefundedAt,
      sale: saleRef(purchaseId, { of: 'booking', id: r.id }),
    }),
  )
}

/** Corporate packages sold at S$0, which reached no payment provider. Finance reads the same rows. */
async function freeCorporate(tenantId: string, clientId: string): Promise<MemberPaymentView[]> {
  const rows = await db
    .select({
      id: purchases.id,
      itemName: sql<string>`coalesce(${corporatePackages.name}, nullif(${purchases.lines}->0->>'description', ''), 'Purchase')`,
      purchaseStatus: purchases.status,
      receiptId: receipts.id,
      createdAt: sql`coalesce(${purchases.settledAt}, ${purchases.createdAt})`.mapWith(purchases.createdAt),
    })
    .from(purchases)
    .leftJoin(corporatePackages, eq(corporatePackages.id, purchases.corporatePackageId))
    .leftJoin(receipts, and(eq(receipts.tenantId, purchases.tenantId), eq(receipts.purchaseId, purchases.id)))
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.clientId, clientId),
        eq(purchases.kind, 'corporate_package'),
        eq(purchases.totalSgd, '0.00'),
        inArray(purchases.status, ['paid', 'refunded']),
      ),
    )
  return rows.map(r =>
    historyOnly({
      ...r,
      kind: 'corporate_package',
      amountSgd: '0.00',
      status: r.purchaseStatus === 'refunded' ? 'refunded' : 'succeeded',
      sale: { of: 'purchase', id: r.id },
    }),
  )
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
    free: false,
    gift: true,
  }))
}
