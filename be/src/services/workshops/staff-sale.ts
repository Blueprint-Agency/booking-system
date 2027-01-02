/**
 * A **Staff Sale** of a workshop place: an admin sells one tier of a workshop
 * from the member's page, at the price they type and paid the way they say. The
 * place is booked at once.
 *
 * Nothing about it is a sale of its own kind. The locks, the room and the one
 * place a member may hold are `book.ts`'s, as a member's own purchase has them;
 * a paid one is delivered as a payment the studio took itself, and a gift is
 * booked as a free place is. What staff may do that a member may not: type a
 * price, book over a time clash once warned, sell to a member under a Booking
 * ban, and add a place on a workshop that has already ended, to record who came.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { auditLog } from '../../db/schema/ledger'
import { workshopTiers } from '../../db/schema/schedule'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { toCents, toSgd } from '../../shared/money'
import { linesTotalCents, saleLine } from '../billing/purchase-lines'
import { openPurchase, purchaseById } from '../billing/purchases'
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
import { SOLD_BY_STAFF } from '../billing/gift-sale'
import { deliverStaffSale } from '../billing/webhook-handler'
import { listActivePromotionsFor } from '../packages/promotions'
import { receiptItem } from '../receipts/snapshot'
import {
  assertWorkshopBookable,
  bookingForPurchase,
  bookSettledPlace,
  holdPlace,
  tierEffectivePrice,
  tierReduction,
} from './book'
import { assertTierDaysFree } from './checkout'

export interface WorkshopStaffSaleInput {
  /** Made by the form when it opens, and the Purchase's id, as a package's is. */
  requestId: string
  clientId: string
  workshopId: string
  workshopTierId: string
  priceSgd: string
  method: StaffSaleMethod
  /** What the form showed: the money the studio took. */
  totalSgd: string
  /** Required for a gift and for any price that is not the one in force now. */
  note?: string | null
  /** Staff were shown what the member already holds at that time, and chose to go on. */
  allowClash?: boolean
  /** Who processed it: `customer`, or a staff id. Required of a new sale (`billing/sale-processor.ts`). */
  processedBy?: string | null
  actedByStaffId: string
}

const AUDIT_ACTION = 'workshop_place_added'

/** Sell a workshop place to a member and book it. All of it is recorded, or none. */
export function sellWorkshopPlaceByStaff(
  tenantId: string,
  asked: WorkshopStaffSaleInput,
): Promise<{ bookingId: string }> {
  const input = { ...asked, workshopId: asked.workshopId.toLowerCase(), workshopTierId: asked.workshopTierId.toLowerCase() }
  const { clientId, workshopId, workshopTierId } = input
  return db.transaction(async () => {
    await holdMember(tenantId, clientId)

    // Under the member's row, so a second press waits for the first and reads it.
    const before = await purchaseById(tenantId, input.requestId)
    if (before) {
      const placed = before.clientId === clientId ? await bookingForPurchase(tenantId, before.id) : undefined
      if (!placed) throw requestAlreadyUsed()
      await assertSameRequest(
        tenantId,
        { table: 'bookings', id: placed.bookingId, action: AUDIT_ACTION },
        requested(input),
        { totalSgd: before.totalSgd, listedUnder: 'workshop purchases' },
      )
      return { bookingId: placed.bookingId }
    }

    const processor = await chosenProcessor(tenantId, input.processedBy)
    // Held before the price is read: an edit to the tier waits, or is seen here.
    const workshop = await holdPlace(tenantId, input)
    if (!workshop) throw new NotFoundError('workshop_not_found')
    const [tier] = await db
      .select()
      .from(workshopTiers)
      .where(
        and(
          eq(workshopTiers.tenantId, tenantId),
          eq(workshopTiers.id, workshopTierId),
          eq(workshopTiers.workshopId, workshopId),
        ),
      )
      .limit(1)
    if (!tier) throw new NotFoundError('workshop_tier_not_found')
    // Not `assertWorkshopOnSale`: an ended workshop is closed to members only.
    if (workshop.lifecycle !== 'active') throw new BadRequestError('workshop_not_active')
    await assertWorkshopBookable(tenantId, input)

    const promos = (await listActivePromotionsFor(tenantId, 'workshop', [workshopId]))[workshopId] ?? []
    const inForce = tierEffectivePrice(tier, promos)
    const { gift, priceCents, note } = staffPrice(input, inForce.baseSgd)

    // Staff's price comes off the one in force, so the Promotion or early bird
    // it was cut from is named too. A gift, and a price above the one in force,
    // owe it nothing. Above the regular price, the price charged is the List
    // Price, so money off is never negative.
    const fromInForce = !gift && priceCents <= toCents(inForce.baseSgd)
    const lines = [
      saleLine({
        description: `${workshop.name} — ${tier.name}`,
        listPriceSgd: toSgd(Math.max(toCents(tier.regularPriceSgd), priceCents)),
        reductions: [fromInForce ? tierReduction(inForce, promos) : null, staffReduction(gift, toSgd(priceCents))],
      }),
    ]
    const totalCents = linesTotalCents(lines)
    assertAgreedTotal(gift, totalCents, input.totalSgd, 'the price')

    // Last, so a yes to the warning is never followed by another refusal.
    if (!input.allowClash) await assertTierDaysFree(tenantId, clientId, workshopId, workshopTierId)

    const appliedPromotionId = fromInForce ? inForce.appliedPromotionId : null
    const listPriceSgd = lines[0]!.listPriceSgd
    const metadata = {
      kind: 'workshop',
      workshop_id: workshopId,
      workshop_tier_id: workshopTierId,
      client_id: clientId,
      item_name: receiptItem(lines),
      ...SOLD_BY_STAFF,
      applied_promotion_id: appliedPromotionId ?? '',
      list_price_sgd: listPriceSgd,
      amount_sgd: toSgd(totalCents),
    }

    let bookingId: string | undefined
    if (input.method === 'gift') {
      const sale = { id: input.requestId, metadata, lines, processor }
      const place = { clientId, workshopId, workshopTierId, listPriceSgd, appliedPromotionId, sale }
      bookingId = (await bookSettledPlace(tenantId, place)).bookingId
    } else {
      const purchase = await openPurchase({
        id: input.requestId,
        tenantId,
        clientId,
        kind: 'workshop',
        totalCents,
        metadata,
        lines,
        processor,
      })
      await deliverStaffSale(
        tenantId,
        {
          metadata: { ...metadata, purchase_id: purchase.id },
          paymentIntentId: `manual_${purchase.id}`,
          capturedSgd: toSgd(totalCents),
        },
        input.method,
      )
      bookingId = (await bookingForPurchase(tenantId, purchase.id))?.bookingId
    }
    // Invariant: the one payment is the whole price, so the sale settled and booked.
    if (!bookingId) throw new Error(`staff sale ${input.requestId} was recorded but booked no place`)

    await db.insert(auditLog).values({
      tenantId,
      actorStaffId: input.actedByStaffId,
      actorType: 'staff',
      action: AUDIT_ACTION,
      targetTable: 'bookings',
      targetId: bookingId,
      payload: {
        ...requested(input),
        clientId,
        purchaseId: input.requestId,
        catalogueSgd: inForce.baseSgd,
        totalSgd: toSgd(totalCents),
      },
    })
    return { bookingId }
  })
}

/**
 * What staff asked for, as the audit log keeps it. Going on over a clash is not
 * part of it: the answer to a warning does not make it another sale.
 */
const requested = (input: WorkshopStaffSaleInput) => ({
  workshopId: input.workshopId,
  workshopTierId: input.workshopTierId,
  priceSgd: askedPrice(input.priceSgd),
  method: input.method,
  note: input.note?.trim() ?? '',
  ...askedProcessor(input.processedBy),
})
