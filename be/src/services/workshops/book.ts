import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import {
  workshops,
  workshopTiers,
  workshopTierDays,
  workshopDays,
} from '../../db/schema/schedule'
import { stripePayments } from '../../db/schema/ledger'
import { isUniqueViolation } from '../../db/unique-violation'
import { logger } from '../../shared/logger'
import { now as clockNow } from '../../lib/clock'
import { generateBookingCodes } from '../bookings/qr'
import { lockMemberTime, memberClash, type HeldWindow } from '../bookings/member-time'
import { openSettledPurchase, type OpenPurchaseInput } from '../billing/purchases'
import type { BillingAddress } from '../billing-details/billing-details'
import { promotionReduction, type LineReduction, type PurchaseLine } from '../billing/purchase-lines'
import { bestPrice, listActivePromotionsFor } from '../packages/promotions'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { toCents } from '../../shared/money'
import { sendWorkshopPurchaseEmail } from '../notifications/send-purchase-email'
import { confirmedPlacesByDay, tierHasRoom } from './capacity'
import { holdWorkshopAgainstTierRemoval } from './tiers'

type WorkshopTierRow = typeof workshopTiers.$inferSelect

/**
 * The member's first booking that overlaps a day the tier covers, leaving out
 * the workshop's own — one body, one session at a time (bookings/member-time).
 */
export async function tierDaysClash(
  tenantId: string,
  clientId: string,
  workshopId: string,
  workshopTierId: string,
): Promise<HeldWindow | null> {
  const days = await db
    .select({ startsAt: workshopDays.startsAt, endsAt: workshopDays.endsAt })
    .from(workshopTierDays)
    .innerJoin(workshopDays, eq(workshopDays.id, workshopTierDays.workshopDayId))
    .where(and(eq(workshopTierDays.tenantId, tenantId), eq(workshopTierDays.workshopTierId, workshopTierId)))
  for (const day of days) {
    const clash = await memberClash(db, tenantId, clientId, day, { kind: 'workshop', id: workshopId })
    if (clash) return clash
  }
  return null
}

/**
 * Is the tier's early-bird price the price right now? While its cutoff is in
 * the future, and only when it is below the regular price: an early-bird
 * price is cut from the regular one (its List Price), so one typed at or above
 * it lowers nothing and is not a price, as a Promotion that is not cheaper is
 * not one (`bestPrice`). Mirrors fe-client's `tierEffectivePrice()`.
 */
export function earlyBirdApplies(
  tier: Pick<WorkshopTierRow, 'regularPriceSgd' | 'earlyBirdPriceSgd' | 'earlyBirdCutoffAt'>,
  now = clockNow(),
): boolean {
  return (
    tier.earlyBirdPriceSgd != null &&
    tier.earlyBirdCutoffAt != null &&
    tier.earlyBirdCutoffAt > now &&
    toCents(tier.earlyBirdPriceSgd) < toCents(tier.regularPriceSgd)
  )
}

/**
 * Effective base price for a tier in SGD ("120.00"), mirroring fe-client's
 * `tierEffectivePrice()`: an early-bird price takes precedence over promotions
 * while it applies (`earlyBirdApplies`); otherwise best-price-wins applies
 * against the regular price. Returns the frozen promotion id only when a
 * promotion (not early-bird) set the price.
 */
export function tierEffectivePrice(
  tier: WorkshopTierRow,
  promos: Parameters<typeof bestPrice>[1],
  now = clockNow(),
): { baseSgd: string; appliedPromotionId: string | null } {
  if (earlyBirdApplies(tier, now)) {
    return { baseSgd: tier.earlyBirdPriceSgd!, appliedPromotionId: null }
  }
  const eff = bestPrice(tier.regularPriceSgd, promos)
  return { baseSgd: eff.effectivePriceSgd, appliedPromotionId: eff.appliedPromotionId }
}

/**
 * What `tierEffectivePrice` lowered the regular price by, as the sale's line
 * says it: the Promotion it chose, or else the early-bird price, which wins
 * while its cutoff is live. At the regular price it lowers nothing, and the
 * line leaves it out.
 */
export function tierReduction(
  eff: ReturnType<typeof tierEffectivePrice>,
  promos: Parameters<typeof bestPrice>[1],
): LineReduction {
  return (
    promotionReduction(promos, eff.appliedPromotionId, eff.baseSgd) ?? {
      source: 'early_bird',
      id: null,
      label: 'Early bird',
      priceSgd: eff.baseSgd,
    }
  )
}

/**
 * A workshop is on sale while it is active and its last day has not ended
 * (fe-client-features §4.1: a past workshop is "Workshop Ended"). Both the
 * checkout and the free-register path ask this before anything is charged or
 * booked. A paid place whose money lands later asks only half of it
 * (`bookWorkshopPaid`): a cancelled workshop is refused and the money goes
 * back, and one that has merely ended still books what was paid for.
 */
export async function assertWorkshopOnSale(
  tenantId: string,
  ws: { id: string; lifecycle: string },
  now = clockNow(),
): Promise<void> {
  if (ws.lifecycle !== 'active') throw new BadRequestError('workshop_not_active')
  const [last] = await db
    .select({ endsAt: sql<Date | null>`max(${workshopDays.endsAt})` })
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), eq(workshopDays.workshopId, ws.id)))
  if (last?.endsAt != null && new Date(last.endsAt) <= now) throw new BadRequestError('workshop_ended')
}

/**
 * Hold a tier's days until the caller's transaction ends, so that places on
 * them are counted and booked by one transaction at a time. Every path that
 * books a place takes this before it counts.
 *
 * In id order, so two tiers sharing days never wait on each other. The workshop
 * row first, as a workshop checkout holds it: a schedule save, which takes that
 * row before it writes days in the editor's order, goes wholly before or after.
 * So does a cancel, which takes it too: the workshop row returned is as it
 * stands until the caller commits.
 */
async function holdTierDays(tenantId: string, workshopId: string, workshopTierId: string) {
  const workshop = await holdWorkshopAgainstTierRemoval(tenantId, workshopId)
  const days = db
    .select({ id: workshopTierDays.workshopDayId })
    .from(workshopTierDays)
    .where(and(eq(workshopTierDays.tenantId, tenantId), eq(workshopTierDays.workshopTierId, workshopTierId)))
  await db
    .select({ id: workshopDays.id })
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), inArray(workshopDays.id, days)))
    .orderBy(workshopDays.id)
    .for('no key update')
  return workshop
}

/**
 * What every path that books a place holds before it reads what it decides on,
 * in this order: the member's time (bookings/member-time), as every other
 * booking path does, then the tier's days. The workshop as it stands until the
 * caller commits, or undefined where this studio has none.
 */
export async function holdPlace(
  tenantId: string,
  place: { clientId: string; workshopId: string; workshopTierId: string },
): Promise<typeof workshops.$inferSelect | undefined> {
  await lockMemberTime(db, tenantId, [place.clientId])
  return holdTierDays(tenantId, place.workshopId, place.workshopTierId)
}

/** 409 `workshop_full` when any day the tier covers has no online place left, across every tier covering it. */
async function assertTierHasRoom(tenantId: string, workshopTierId: string): Promise<void> {
  const tierDayRows = await db
    .select({ dayId: workshopTierDays.workshopDayId, cap: workshopDays.capacityOnline })
    .from(workshopTierDays)
    .innerJoin(workshopDays, eq(workshopDays.id, workshopTierDays.workshopDayId))
    .where(and(eq(workshopTierDays.tenantId, tenantId), eq(workshopTierDays.workshopTierId, workshopTierId)))
  const bookedByDay = await confirmedPlacesByDay(tenantId, tierDayRows.map(r => r.dayId))
  if (!tierHasRoom(tierDayRows, bookedByDay)) throw new ConflictError('workshop_full')
}

/**
 * The gate for workshop bookings, run BEFORE creating a Stripe Checkout
 * session, so nobody is charged for a place already gone, and again when the
 * place is booked:
 *
 *   409 already_booked — the client already holds a confirmed booking for this workshop
 *   409 workshop_full  — any day covered by the tier has no online capacity left
 *
 * On its own it holds nothing: the last place may go while the member pays, so
 * the booking asks again under `lockMemberTime` and `holdTierDays`.
 */
export async function assertWorkshopBookable(
  tenantId: string,
  args: {
    clientId: string
    workshopId: string
    workshopTierId: string
  },
): Promise<void> {
  const [dup] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.clientId, args.clientId),
        eq(bookings.workshopId, args.workshopId),
        eq(bookings.kind, 'workshop'),
        eq(bookings.state, 'confirmed'),
      ),
    )
    .limit(1)
  if (dup) throw new ConflictError('already_booked')

  await assertTierHasRoom(tenantId, args.workshopTierId)
}

export interface BookWorkshopInput {
  clientId: string
  workshopId: string
  workshopTierId: string
  /** stripe payment intent id — null for free workshops. */
  paymentIntentId: string | null
  /**
   * The Purchase that bought the place — the settled S$0.00 one for a free
   * workshop, which reaches no payment provider. A workshop's booking IS the
   * purchase, so this is the pointer a Refund routes on, in place of the
   * payment intent.
   */
  purchaseId?: string | null
  /** amount paid in SGD as "120.00". "0.00" for free workshops. */
  amountSgd: string
  /**
   * The List Price the place records (§15): the tier's regular price, the
   * headline figure an early-bird price or a Promotion is cut from, as the
   * member was shown it. Supplied by the caller, who knows which sale this is:
   * a paid place's checkout froze it on the Purchase, and a free place's is
   * the one its own Purchase line was priced at. A free workshop stores it
   * against zero paid, same as a comp grant; a zero would hide the giveaway.
   * The money off is derived (list minus paid) and never stored.
   */
  listPriceSgd: string
  /** frozen promotion applied at purchase; null if none. */
  appliedPromotionId?: string | null
  /** frozen Promo Code the member typed at purchase (§11); null if none. */
  appliedPromoCodeId?: string | null
}

/**
 * Insert a confirmed workshop booking. Used by:
 *  - billing webhook (Stripe-paid workshops) via bookWorkshopPaid
 *  - free workshop checkout (price 0) via bookWorkshopFree
 *
 * Idempotent on the Purchase via the partial unique index
 * `bookings_purchase_unique`. Updates the matching stripe_payments row, still
 * keyed on the intent, which is the identifier the provider's own calls need.
 *
 * `created` says whether THIS call inserted the booking (§13) — the flag the
 * confirmation email is gated on, so a redelivered webhook confirms once.
 */
async function insertWorkshopBooking(
  tenantId: string,
  input: BookWorkshopInput,
): Promise<{ bookingId: string; qrToken: string; code: string; created: boolean }> {
  const { qrToken, code } = generateBookingCodes()

  // Idempotency: if a booking already exists for this sale, return it.
  if (input.purchaseId) {
    const existing = await bookingForPurchase(tenantId, input.purchaseId)
    if (existing) return { ...existing, created: false }
  }

  try {
    const [row] = await db
      .insert(bookings)
      .values({
        tenantId,
        clientId: input.clientId,
        kind: 'workshop',
        workshopId: input.workshopId,
        workshopTierId: input.workshopTierId,
        appliedPromotionId: input.appliedPromotionId ?? null,
        appliedPromoCodeId: input.appliedPromoCodeId ?? null,
        listPriceSgd: input.listPriceSgd,
        amountPaidSgd: input.amountSgd,
        state: 'confirmed',
        qrToken,
        code,
        purchaseId: input.purchaseId ?? null,
      })
      .returning({ id: bookings.id })

    const bookingId = row!.id

    // Only the delivery that inserted writes this, and it is the only writer of
    // `succeeded` for a workshop — the race loser below returns before it,
    // because the winner has already done it.
    //
    // Never over a refund: the provider redelivers for days and the
    // confirmation page can replay the same session by hand, and this
    // column is what says what a Refund still has to return.
    if (input.paymentIntentId) {
      await db
        .update(stripePayments)
        .set({ status: 'succeeded', bookingId })
        .where(
          and(
            eq(stripePayments.tenantId, tenantId),
            eq(stripePayments.paymentIntentId, input.paymentIntentId),
            ne(stripePayments.status, 'refunded'),
          ),
        )
    }

    return { bookingId, qrToken, code, created: true }
  } catch (err: unknown) {
    // The idempotency read above lost a race — the webhook and the confirmation
    // page's sync-session both deliver one purchase. The index picks the winner;
    // the loser returns the winner's booking rather than failing the member.
    if (input.purchaseId && isUniqueViolation(err, 'bookings_purchase_unique')) {
      const existing = await bookingForPurchase(tenantId, input.purchaseId)
      if (existing) return { ...existing, created: false }
    }
    throw err
  }
}

/** The booking already made for a Purchase, if any (§13 idempotency). */
export async function bookingForPurchase(
  tenantId: string,
  purchaseId: string,
): Promise<{ bookingId: string; qrToken: string; code: string } | undefined> {
  const [row] = await db
    .select({ id: bookings.id, qrToken: bookings.qrToken, code: bookings.code })
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.purchaseId, purchaseId)))
    .limit(1)
  return row ? { bookingId: row.id, qrToken: row.qrToken, code: row.code } : undefined
}

/**
 * A place the member has paid for. It is recorded at the List Price checkout
 * showed (`frozenListPriceSgd`, read off the Purchase's own copy), whatever an
 * Admin did to the tier since. A Purchase from before checkout recorded one
 * carries none, and is booked at the tier's price as it stands.
 *
 * The tier must still be there and have room, the workshop must not have been
 * cancelled, and the member must hold no other place in it: a payment that lands
 * on a removed tier (WSP-27), a full one (WSP-43), a cancelled workshop (WSP-63)
 * or a second checkout for the same workshop (WSP-65) is given back, and
 * freezing the price lifts none of these checks. A sale already booked keeps its
 * place.
 */
export async function bookWorkshopPaid(
  tenantId: string,
  input: Omit<BookWorkshopInput, 'listPriceSgd'> & {
    paymentIntentId: string
    purchaseId: string
    frozenListPriceSgd?: string | null
  },
): Promise<{ bookingId: string; qrToken: string; code: string; created: boolean }> {
  const { frozenListPriceSgd, ...booking } = input
  // So two sales of theirs landing at once take turns and the second sees the
  // first one's place.
  const workshop = await holdPlace(tenantId, input)
  const [tier] = await db
    .select({ regularPriceSgd: workshopTiers.regularPriceSgd })
    .from(workshopTiers)
    .where(and(eq(workshopTiers.tenantId, tenantId), eq(workshopTiers.id, input.workshopTierId)))
    .limit(1)
  if (!tier) throw new NotFoundError('workshop_tier_not_found')
  if (!(await bookingForPurchase(tenantId, input.purchaseId))) {
    if (workshop?.lifecycle === 'cancelled') throw new BadRequestError('workshop_not_active')
    await assertWorkshopBookable(tenantId, input)
  }

  const placed = await insertWorkshopBooking(tenantId, { ...booking, listPriceSgd: frozenListPriceSgd ?? tier.regularPriceSgd })
  // Only a delivery that inserted the place booked it at the tier price: the
  // loser of a race, or a redelivery, gets the winner's booking back.
  if (placed.created && frozenListPriceSgd == null) {
    logger.info(
      { purchaseId: input.purchaseId, workshopTierId: input.workshopTierId },
      'stripe-webhook: a workshop sale checked out before its List Price was recorded is booked at the tier price as it stands',
    )
  }
  return placed
}

export async function bookWorkshopFree(
  tenantId: string,
  args: {
    clientId: string
    workshopId: string
    workshopTierId: string
    /**
     * A Promo Code whose discount took the total to zero (§10). Such a purchase
     * skips the payment provider entirely and grants here, so the tier's own
     * price is allowed to be above zero when one is present.
     */
    appliedPromoCodeId?: string | null
    /** The place as its Purchase records it, adding up to S$0.00. */
    lines: PurchaseLine[]
    /** The member's chosen Billing details, copied onto the Purchase. */
    billTo?: BillingAddress | null
  },
): Promise<{ bookingId: string; qrToken: string; code: string }> {
  const [tier] = await db
    .select()
    .from(workshopTiers)
    .where(
      and(
        eq(workshopTiers.tenantId, tenantId),
        eq(workshopTiers.id, args.workshopTierId),
        eq(workshopTiers.workshopId, args.workshopId),
      ),
    )
    .limit(1)
  if (!tier) throw new NotFoundError('workshop_tier_not_found')

  const [ws] = await db
    .select()
    .from(workshops)
    .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, args.workshopId)))
    .limit(1)
  if (!ws) throw new NotFoundError('workshop_not_found')
  await assertWorkshopOnSale(tenantId, ws)

  const promos = await listActivePromotionsFor(tenantId, 'workshop', [args.workshopId])
  const eff = tierEffectivePrice(tier, promos[args.workshopId] ?? [])
  if (Number(eff.baseSgd) > 0 && !args.appliedPromoCodeId) {
    throw new BadRequestError('workshop_is_not_free')
  }

  return bookSettledPlace(tenantId, {
    clientId: args.clientId,
    workshopId: args.workshopId,
    workshopTierId: args.workshopTierId,
    listPriceSgd: tier.regularPriceSgd,
    appliedPromotionId: eff.appliedPromotionId,
    appliedPromoCodeId: args.appliedPromoCodeId ?? null,
    sale: {
      metadata: {
        kind: 'workshop',
        workshop_id: args.workshopId,
        workshop_tier_id: args.workshopTierId,
        client_id: args.clientId,
        promo_code_id: args.appliedPromoCodeId ?? '',
        applied_promotion_id: eff.appliedPromotionId ?? '',
      },
      lines: args.lines,
      billTo: args.billTo ?? null,
    },
  })
}

/**
 * Book a place that costs nothing, and the S$0.00 sale it is: a member's free
 * place, or a gift from the studio (`./staff-sale.ts`). Whoever calls it has
 * decided it is free; this asks only whether there is a place to give.
 */
export async function bookSettledPlace(
  tenantId: string,
  args: Pick<
    BookWorkshopInput,
    'clientId' | 'workshopId' | 'workshopTierId' | 'listPriceSgd' | 'appliedPromotionId' | 'appliedPromoCodeId'
  > & { sale: Pick<OpenPurchaseInput, 'id' | 'metadata' | 'lines' | 'billTo' | 'processor'> },
): Promise<{ bookingId: string; qrToken: string; code: string }> {
  const { sale, ...place } = args
  const booked = await db.transaction(async () => {
    // A free place has no provider session to be idempotent on: its Purchase
    // is opened below, by this call, so duplicates (and capacity) are gated
    // explicitly, before a Purchase exists to be orphaned by the refusal. Held
    // first, so a second Register from the same member at the same moment (a
    // double tap) waits until this one commits, then sees its place and is
    // refused `already_booked` before it opens a Purchase of its own, and
    // another member after the last place is refused `workshop_full`.
    await holdPlace(tenantId, args)
    await assertWorkshopBookable(tenantId, args)

    // A free place is still a sale: its Purchase opens and closes here, because
    // a total of zero leaves nothing outstanding, and the booking points at it
    // as a paid place points at the Purchase its payment settled.
    const purchase = await openSettledPurchase({ ...sale, tenantId, clientId: args.clientId, kind: 'workshop' })

    return insertWorkshopBooking(tenantId, {
      ...place,
      paymentIntentId: null,
      purchaseId: purchase.id,
      amountSgd: '0.00',
      // The List Price its own Purchase line was priced at, decided in the
      // request that priced it, so the place and its S$0.00 Receipt agree.
      listPriceSgd: sale.lines[0]?.listPriceSgd ?? place.listPriceSgd,
    })
  })

  // The worst case in the set (§13): a confirmed booking with a QR code and a
  // date, so it must send. The Purchase was opened just above,
  // so this call always inserts the booking and always sends, once the
  // request's transaction has committed (`afterCommit`). The helper cannot throw.
  afterCommit(() => sendWorkshopPurchaseEmail(tenantId, booked.bookingId))
  return booked
}
