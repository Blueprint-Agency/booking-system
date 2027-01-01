/**
 * A **Staff Sale** of Merch: an admin sells one item from the member's page, at
 * the price they type and paid the way they say.
 *
 * It is a sale like a member's own: a Purchase, a Merch Order, a Receipt and a
 * line in Finance. A paid one is delivered as a payment the studio took itself,
 * and a gift is recorded as a free item is. Either way the order takes the
 * Purchase's id: a gift has no payment, so nothing else says which sale it is.
 * One item, no quantity, as in the member's checkout.
 */
import { and, eq } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { merch, merchOrders } from '../../db/schema/catalog'
import { auditLog } from '../../db/schema/ledger'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { toCents, toSgd } from '../../shared/money'
import { SOLD_BY_STAFF } from '../billing/gift-sale'
import { linesTotalCents, saleLine } from '../billing/purchase-lines'
import { openPurchase, openSettledPurchase, purchaseById } from '../billing/purchases'
import { chosenProcessor } from '../billing/sale-processor'
import {
  askedPrice,
  askedProcessor,
  assertAgreedTotal,
  assertSameRequest,
  holdMember,
  requestAlreadyUsed,
  staffPrice,
  staffReduction,
  type StaffSaleMethod,
} from '../billing/staff-sale'
import { deliverStaffSale } from '../billing/webhook-handler'
import { sendPurchaseReceiptEmail } from '../notifications/send-purchase-email'
import { receiptItem } from '../receipts/snapshot'
import { recordMerchOrder } from './merch-orders'

export interface MerchStaffSaleInput {
  /** Made by the form when it opens, and the id of the Purchase and of its order: sent twice, it is one sale. */
  requestId: string
  clientId: string
  merchId: string
  priceSgd: string
  method: StaffSaleMethod
  /** What the form showed: the money the studio took. */
  totalSgd: string
  /** Required for a gift and for any price that is not the item's. */
  note?: string | null
  /** Who processed it: `customer`, or a staff id. Required of a new sale (`billing/sale-processor.ts`). */
  processedBy?: string | null
  actedByStaffId: string
}

const AUDIT_ACTION = 'merch_sold'

/** Sell a Merch item to a member. All of it is recorded, or none. */
export function sellMerchByStaff(tenantId: string, asked: MerchStaffSaleInput): Promise<{ orderId: string }> {
  const input = { ...asked, merchId: asked.merchId.toLowerCase() }
  const { clientId } = input
  return db.transaction(async () => {
    await holdMember(tenantId, clientId)

    // Under the member's row, so a second press waits for the first and reads it.
    const before = await purchaseById(tenantId, input.requestId)
    if (before) {
      const order = await staffOrder(tenantId, clientId, before.id)
      if (!order) throw requestAlreadyUsed()
      await assertSameRequest(
        tenantId,
        { table: 'merch_orders', id: order.id, action: AUDIT_ACTION },
        requested(input),
        { totalSgd: before.totalSgd, listedUnder: 'payments' },
      )
      return { orderId: order.id }
    }

    const processor = await chosenProcessor(tenantId, input.processedBy)
    // Held, so an edit, an archive or a delete of the item waits for the sale.
    const [item] = await db
      .select()
      .from(merch)
      .where(and(eq(merch.tenantId, tenantId), eq(merch.id, input.merchId)))
      .limit(1)
      .for('share')
    if (!item) throw new NotFoundError('merch_not_found')
    if (item.archivedAt) throw new BadRequestError('merch_not_available')

    const { gift, priceCents } = staffPrice(input, item.priceSgd)
    // Sold above the item's price, the price charged is the List Price, so money
    // off is never negative.
    const lines = [
      saleLine({
        description: item.title,
        listPriceSgd: toSgd(Math.max(toCents(item.priceSgd), priceCents)),
        reductions: [staffReduction(gift, toSgd(priceCents))],
      }),
    ]
    const totalCents = linesTotalCents(lines)
    assertAgreedTotal(gift, totalCents, input.totalSgd, 'the price')

    const sale = {
      id: input.requestId,
      tenantId,
      clientId,
      kind: 'merch' as const,
      lines,
      processor,
      metadata: {
        kind: 'merch',
        merch_id: item.id,
        client_id: clientId,
        merch_title: item.title,
        item_name: receiptItem(lines),
        ...SOLD_BY_STAFF,
        amount_sgd: toSgd(totalCents),
      },
    }

    if (input.method === 'gift') {
      const purchase = await openSettledPurchase(sale)
      await recordMerchOrder({
        id: purchase.id,
        tenantId,
        clientId,
        merchId: item.id,
        title: item.title,
        amountSgd: '0.00',
        paymentIntentId: null,
      })
      afterCommit(() => sendPurchaseReceiptEmail(tenantId, purchase.id))
    } else {
      const purchase = await openPurchase({ ...sale, totalCents })
      await deliverStaffSale(
        tenantId,
        {
          metadata: { ...sale.metadata, purchase_id: purchase.id },
          paymentIntentId: `manual_${purchase.id}`,
          capturedSgd: toSgd(totalCents),
        },
        input.method,
      )
    }
    const order = await staffOrder(tenantId, clientId, input.requestId)
    // Invariant: the one payment is the whole price, so the sale settled and made its order.
    if (!order) throw new Error(`staff sale ${input.requestId} was recorded but made no merch order`)

    await db.insert(auditLog).values({
      tenantId,
      actorStaffId: input.actedByStaffId,
      actorType: 'staff',
      action: AUDIT_ACTION,
      targetTable: 'merch_orders',
      targetId: order.id,
      payload: {
        ...requested(input),
        clientId,
        purchaseId: order.id,
        catalogueSgd: item.priceSgd,
        totalSgd: toSgd(totalCents),
      },
    })
    return { orderId: order.id }
  })
}

/** What staff asked for, as the audit log keeps it. */
const requested = (input: MerchStaffSaleInput) => ({
  merchId: input.merchId,
  priceSgd: askedPrice(input.priceSgd),
  method: input.method,
  note: input.note?.trim() ?? '',
  ...askedProcessor(input.processedBy),
})

/** The order a Staff Sale made, which has its Purchase's id. A member's own checkout makes none like it. */
async function staffOrder(tenantId: string, clientId: string, purchaseId: string) {
  const [row] = await db
    .select({ id: merchOrders.id })
    .from(merchOrders)
    .where(and(eq(merchOrders.tenantId, tenantId), eq(merchOrders.clientId, clientId), eq(merchOrders.id, purchaseId)))
    .limit(1)
  return row
}
