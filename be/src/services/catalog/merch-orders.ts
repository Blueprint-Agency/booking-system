/**
 * Buying merch, and the member's own history of it.
 *
 * The same shape as the workshop and package checkouts (`CheckoutQuote`): price
 * it here, let the route hand the lines to Stripe, and let the webhook record
 * what was delivered. No Promo Codes and no quantity — one item, one purchase.
 * Nothing is shipped, so there is nothing to fulfil: the order row is the
 * receipt the studio hands the item over against.
 */
import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { merch, merchOrders } from '../../db/schema/catalog'
import { purchases, stripePayments } from '../../db/schema/ledger'
import { sendPurchaseReceiptEmail } from '../notifications/send-purchase-email'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { toCents } from '../../shared/money'
import {
  grantsWithoutPaying,
  saleDescription,
  type CheckoutQuote,
} from '../billing/checkout-session'
import { openSettledPurchase } from '../billing/purchases'
import type { BillingAddress } from '../billing-details/billing-details'
import { saleLine } from '../billing/purchase-lines'
import { tenantBusinessName } from '../tenants/mail-identity'

type MerchOrderRow = typeof merchOrders.$inferSelect
type MerchCheckout = CheckoutQuote<{ orderId: string }>

export async function beginMerchCheckout(input: {
  tenantId: string
  clientId: string
  merchId: string
  /** The member's chosen Billing details: a free item is billed to them here. */
  billTo: BillingAddress
}): Promise<MerchCheckout> {
  const [item] = await db
    .select()
    .from(merch)
    .where(and(eq(merch.tenantId, input.tenantId), eq(merch.id, input.merchId)))
    .limit(1)
  if (!item) throw new NotFoundError('merch_not_found')
  if (item.archivedAt) throw new BadRequestError('merch_not_available')

  const totalCents = toCents(item.priceSgd)
  // One item, no Promotion and no Promo Code: its line is its price.
  const lines = [saleLine({ description: item.title, listPriceSgd: item.priceSgd })]

  // A free item still becomes an order — it is the line the studio hands it over
  // against — it just never reaches the payment provider.
  if (grantsWithoutPaying(totalCents)) {
    const order = await recordMerchOrder({
      tenantId: input.tenantId,
      clientId: input.clientId,
      merchId: item.id,
      title: item.title,
      amountSgd: '0.00',
      paymentIntentId: null,
    })
    // A free item is still a sale — the Purchase opens and closes here, because
    // a total of zero leaves nothing outstanding.
    const purchase = await openSettledPurchase({
      tenantId: input.tenantId,
      clientId: input.clientId,
      kind: 'merch',
      metadata: {
        kind: 'merch',
        merch_id: item.id,
        client_id: input.clientId,
        merch_title: item.title,
      },
      lines,
      billTo: input.billTo,
    })
    // Its S$0.00 Receipt, which that Purchase was issued, is the member's
    // email, once the order's transaction has committed. The sender
    // reports and swallows, so a failed send cannot undo the order.
    const tenantId = input.tenantId
    afterCommit(() => sendPurchaseReceiptEmail(tenantId, purchase.id))
    return { outcome: 'granted', orderId: order.id }
  }

  return {
    outcome: 'checkout',
    purchaseLines: lines,
    lines: [
      {
        name: item.title,
        description: saleDescription(await tenantBusinessName(input.tenantId)),
        amountCents: totalCents,
      },
    ],
    expiresAt: null,
    metadata: {
      kind: 'merch',
      merch_id: item.id,
      client_id: input.clientId,
      // Frozen here rather than re-read at webhook time: this is the title the
      // member saw when they paid.
      merch_title: item.title,
      amount_sgd: (totalCents / 100).toFixed(2),
    },
  }
}

/**
 * Write the purchase. Idempotent on the payment intent — the webhook and the
 * confirmation page's sync-session both deliver the same session, and the second
 * one must not double-charge the history.
 */
export async function recordMerchOrder(input: {
  tenantId: string
  clientId: string
  merchId: string | null
  title: string
  amountSgd: string
  paymentIntentId: string | null
  /** When it was paid for, which for a payment delivered late is not now. */
  soldAt?: Date
}): Promise<MerchOrderRow> {
  const [inserted] = await db
    .insert(merchOrders)
    .values({
      tenantId: input.tenantId,
      clientId: input.clientId,
      merchId: input.merchId,
      title: input.title,
      amountSgd: input.amountSgd,
      stripePaymentIntentId: input.paymentIntentId,
      createdAt: input.soldAt,
    })
    // Both columns, because `merch_orders_intent_unique` is scoped to the Tenant
    // (migration 0040) and Postgres refuses an ON CONFLICT target that does not
    // match a unique index exactly. The lookup below already pairs them too.
    .onConflictDoNothing({ target: [merchOrders.tenantId, merchOrders.stripePaymentIntentId] })
    .returning()
  if (inserted) return inserted

  const [existing] = await db
    .select()
    .from(merchOrders)
    .where(
      and(
        eq(merchOrders.tenantId, input.tenantId),
        eq(merchOrders.stripePaymentIntentId, input.paymentIntentId!),
      ),
    )
    .limit(1)
  return existing!
}

/** `refunded`: the sale's money went back, so there is nothing to collect. A free item has no payment and is never refunded. */
type MerchOrderView = MerchOrderRow & { refunded: boolean }

export async function listMerchOrders(
  tenantId: string,
  clientId: string,
): Promise<MerchOrderView[]> {
  return db
    .select({
      ...getTableColumns(merchOrders),
      refunded: sql<boolean>`coalesce(${purchases.status} = 'refunded', false)`,
    })
    .from(merchOrders)
    .leftJoin(
      stripePayments,
      and(
        eq(stripePayments.tenantId, merchOrders.tenantId),
        eq(stripePayments.paymentIntentId, merchOrders.stripePaymentIntentId),
      ),
    )
    .leftJoin(
      purchases,
      and(eq(purchases.tenantId, merchOrders.tenantId), eq(purchases.id, stripePayments.purchaseId)),
    )
    .where(and(eq(merchOrders.tenantId, tenantId), eq(merchOrders.clientId, clientId)))
    .orderBy(desc(merchOrders.createdAt))
}

export function serializeMerchOrder(row: MerchOrderView) {
  return {
    id: row.id,
    merch_id: row.merchId,
    title: row.title,
    amount_sgd: row.amountSgd,
    purchased_at: row.createdAt,
    refunded: row.refunded,
  }
}
