/**
 * Redeeming a Promo Code at checkout (spec-pre-launch-batch.md §10–§11).
 *
 * The rules are pure and live in `promo-codes.ts`; this is the database half —
 * the row lock, the Hold, and the flip to Consumed. Nothing here decides
 * anything the pure module could decide.
 *
 * The cap is hard because the *place* is claimed when checkout starts, not when
 * payment succeeds: the code's row is locked, the places are counted under that
 * lock, and a `held` row is upserted with the payment session's own expiry. Two
 * members racing for the last place are serialised by the lock, so one is told
 * "fully claimed" BEFORE paying rather than after.
 *
 * Nothing sweeps a lapsed Hold. A used place is `consumed OR held_until > now()`
 * and `occupiesPlace` is the whole of that mechanism.
 *
 * The one call out to the payment provider is `endEarlierCheckouts`: a Hold is
 * one row per member and code, so a second checkout takes it over, and the
 * checkout it was taken from has to stop being payable at the discount.
 */
import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { db } from '../../db'
import { purchases } from '../../db/schema/ledger'
import { paynowPayments } from '../../db/schema/paynow'
import {
  classPackages,
  promoCodeProducts,
  promoCodeRedemptions,
  promoCodes,
  ptPackages,
} from '../../db/schema/packages'
import { workshopTiers, workshops } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { outbound } from '../../lib/outbound'
import { stripeForTenant } from '../../lib/stripe'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { reportError } from '../../shared/logger'
import { toCents } from '../../shared/money'
import { bestPrice, listActivePromotionsFor } from './promotions'
import { countingWrongCodes } from './promo-attempts'
import { tierEffectivePrice } from '../workshops/book'
import {
  evaluatePromoCode,
  holdExpiryFrom,
  normaliseCode,
  refusalMessage,
  type ProductRef,
} from './promo-codes'

export interface RedemptionInput {
  /**
   * Whose code this is. The text is unique per Tenant, not per platform, so a
   * member typing SUMMER gets their own studio's SUMMER and never another's.
   */
  tenantId: string
  /** What the member typed. Normalised here — entry is case- and space-insensitive. */
  codeText: string
  clientId: string
  product: ProductRef
  /** Named in the out-of-scope sentence. */
  productName: string
  /** Price after any automatic Promotion — a code takes its cut of that figure. */
  basePriceSgd: string
  /**
   * Money in the same sale that the code does not reach, in cents — a
   * Cross-Location Add-On bought beside the plan. A code that takes the plan to
   * zero leaves a sale that is still paid for while this is above zero, so the
   * Redemption is Held for that payment rather than Consumed on the spot.
   */
  alongsideCents?: number
}

export interface AppliedPromoCode {
  promoCodeId: string
  /** The normalised, stored form. */
  code: string
  label: string
  discountSgd: string
  effectivePriceSgd: string
  /**
   * When the Hold lapses — the moment the payment session must expire at too.
   * Null for an uncapped code, whose checkout keeps the standard 24 hours.
   */
  holdExpiresAt: Date | null
}

/** A bad code is refused, never silently ignored and charged at full price. */
function refuse(refusal: Parameters<typeof refusalMessage>[0], productName: string): never {
  throw new BadRequestError('promo_code_invalid', {
    reason: refusal,
    message: refusalMessage(refusal, productName),
  })
}

/**
 * How a code's row is held while its places are counted and claimed. It waits
 * for itself and for an Admin's edit of the row, so claims take turns. It does
 * not wait for a booking that only names the code: a paid workshop place writes
 * one while holding the workshop's day, which a free place holding the code is
 * waiting for (WSP-47).
 */
const CODE_LOCK = 'no key update'

async function readCode(
  tx: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0],
  tenantId: string,
  codeText: string,
  lock: boolean,
) {
  const q = tx
    .select()
    .from(promoCodes)
    .where(
      and(eq(promoCodes.tenantId, tenantId), eq(promoCodes.code, normaliseCode(codeText))),
    )
  const [code] = lock ? await q.for(CODE_LOCK).limit(1) : await q.limit(1)
  if (!code) return null
  const [scope, redemptions] = await Promise.all([
    tx
      .select()
      .from(promoCodeProducts)
      .where(
        and(
          eq(promoCodeProducts.tenantId, tenantId),
          eq(promoCodeProducts.promoCodeId, code.id),
        ),
      ),
    tx
      .select()
      .from(promoCodeRedemptions)
      .where(
        and(
          eq(promoCodeRedemptions.tenantId, tenantId),
          eq(promoCodeRedemptions.promoCodeId, code.id),
        ),
      ),
  ])
  return { code, scope, redemptions }
}

/**
 * What is being bought, named and priced. The validation endpoint takes the
 * product alongside the code so it can answer the scope case — a green tick
 * contradicted by a refusal seconds later is worse than no tick at all.
 *
 * A workshop is identified by its workshop id, never its tier: scoping is at
 * workshop level. The tier only sets the price.
 */
export async function describeProduct(
  tenantId: string,
  input:
    | { packageKind: 'class' | 'pt'; packageId: string }
    | { workshopId: string; workshopTierId: string },
): Promise<{ product: ProductRef; name: string; basePriceSgd: string }> {
  if ('workshopId' in input) {
    const [tier] = await db
      .select()
      .from(workshopTiers)
      .where(
        and(
          eq(workshopTiers.tenantId, tenantId),
          eq(workshopTiers.id, input.workshopTierId),
          eq(workshopTiers.workshopId, input.workshopId),
        ),
      )
      .limit(1)
    if (!tier) throw new NotFoundError('workshop_tier_not_found')
    const [ws] = await db
      .select({ name: workshops.name })
      .from(workshops)
      .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, input.workshopId)))
      .limit(1)
    if (!ws) throw new NotFoundError('workshop_not_found')
    const promos = await listActivePromotionsFor(tenantId, 'workshop', [input.workshopId])
    const eff = tierEffectivePrice(tier, promos[input.workshopId] ?? [])
    return {
      product: { productType: 'workshop', productId: input.workshopId },
      name: `${ws.name} — ${tier.name}`,
      basePriceSgd: eff.baseSgd,
    }
  }

  const table = input.packageKind === 'class' ? classPackages : ptPackages
  const productType = input.packageKind === 'class' ? 'class_package' : 'pt_package'
  const [pkg] = await db
    .select({ id: table.id, name: table.name, priceSgd: table.priceSgd })
    .from(table)
    .where(
      and(eq(table.tenantId, tenantId), eq(table.id, input.packageId), isNull(table.deletedAt)),
    )
    .limit(1)
  if (!pkg) {
    throw new NotFoundError(
      input.packageKind === 'class' ? 'class_package_not_found' : 'pt_package_not_found',
    )
  }
  const promos = await listActivePromotionsFor(tenantId, productType, [pkg.id])
  const eff = bestPrice(pkg.priceSgd, promos[pkg.id] ?? [])
  return {
    product: { productType, productId: pkg.id },
    name: pkg.name,
    basePriceSgd: eff.effectivePriceSgd,
  }
}

/**
 * Read-only preview for the validation endpoint. It takes the product as well
 * as the code so it can answer the scope case — otherwise a green tick would be
 * contradicted by a refusal seconds later. It takes no Hold: a place is claimed
 * when checkout starts, not when a member types.
 */
export const previewPromoCode = (input: RedemptionInput): Promise<AppliedPromoCode> =>
  countingWrongCodes(input, () => readPreview(input))

async function readPreview(input: RedemptionInput): Promise<AppliedPromoCode> {
  const found = await readCode(db, input.tenantId, input.codeText, false)
  const evaluated = evaluatePromoCode({
    code: found?.code ?? null,
    scope: found?.scope ?? [],
    redemptions: found?.redemptions ?? [],
    clientId: input.clientId,
    product: input.product,
    basePriceSgd: input.basePriceSgd,
  })
  if (!evaluated.ok) refuse(evaluated.refusal, input.productName)
  return {
    promoCodeId: found!.code.id,
    code: found!.code.code,
    label: found!.code.label,
    discountSgd: evaluated.discountSgd,
    effectivePriceSgd: evaluated.effectivePriceSgd,
    holdExpiresAt: null,
  }
}

/**
 * The code as checkout should apply it. A line a Promotion (or an early bird)
 * already took to zero has nothing left to discount, so the code is checked but
 * no place is claimed and nothing is frozen onto the purchase — a member does
 * not spend their one use on something it cannot reduce, and gets back null. A
 * bad code is refused either way, never silently accepted into a full-price
 * charge.
 *
 * Which of the two it is, is read off the price rather than chosen by the
 * caller: choosing it twice is how the two checkout paths would come to disagree.
 */
export const applyPromoCode = (input: RedemptionInput): Promise<AppliedPromoCode | null> =>
  countingWrongCodes(input, async () => {
    if (toCents(input.basePriceSgd) > 0) return holdPromoCode(input)
    await readPreview(input)
    return null
  })

/**
 * Claim a place. Run at the start of checkout, before the payment session
 * exists, so the session can be given the Hold's own expiry.
 *
 * A discount that takes the whole sale to zero skips the payment provider
 * entirely, so its Redemption is written straight to `consumed` — there is no
 * later webhook to flip it. One that zeroes the line it reaches while the sale
 * still charges for something beside it (`alongsideCents`) is Held like any
 * other, and the payment for the rest consumes it: Consumed on the spot, a
 * checkout the member walked away from would spend their one use of the code,
 * and the Redemption would name no payment for a Refund to hand it back on.
 */
async function holdPromoCode(input: RedemptionInput): Promise<AppliedPromoCode> {
  return db.transaction(async tx => {
    const now = clockNow()
    const found = await readCode(tx, input.tenantId, input.codeText, true)
    const evaluated = evaluatePromoCode({
      code: found?.code ?? null,
      scope: found?.scope ?? [],
      redemptions: found?.redemptions ?? [],
      clientId: input.clientId,
      product: input.product,
      basePriceSgd: input.basePriceSgd,
      now,
    })
    if (!evaluated.ok) refuse(evaluated.refusal, input.productName)

    const code = found!.code
    // The member's own Hold is being taken over — another tab, or a checkout
    // they walked away from. Whatever page that checkout opened must be dead
    // before this one exists, or both could be paid at the discount.
    if (found!.redemptions.some(r => r.clientId === input.clientId && r.status === 'held')) {
      await endEarlierCheckouts(tx, input.tenantId, input.clientId, code.id, input.productName)
    }

    const free = toCents(evaluated.effectivePriceSgd) + (input.alongsideCents ?? 0) <= 0
    const heldUntil = holdExpiryFrom(now)
    const row = {
      status: free ? ('consumed' as const) : ('held' as const),
      heldUntil,
      consumedAt: free ? now : null,
      discountSgd: evaluated.discountSgd,
    }
    // Upsert, not insert: a member who abandoned a checkout and came back owns
    // this row already, and the one-use-per-member index is what makes the
    // retry update it rather than collide. The index is partial (§14), so the
    // conflict target carries its predicate — a `refunded` row is outside it and
    // survives as the evidence of a buy-refund-buy loop rather than being
    // overwritten by the next attempt.
    await tx
      .insert(promoCodeRedemptions)
      .values({ tenantId: input.tenantId, promoCodeId: code.id, clientId: input.clientId, ...row })
      .onConflictDoUpdate({
        target: [promoCodeRedemptions.promoCodeId, promoCodeRedemptions.clientId],
        targetWhere: sql`${promoCodeRedemptions.status} <> 'refunded'`,
        set: { ...row, stripePaymentIntentId: null, updatedAt: now },
      })

    return {
      promoCodeId: code.id,
      code: code.code,
      label: code.label,
      discountSgd: evaluated.discountSgd,
      effectivePriceSgd: evaluated.effectivePriceSgd,
      // Only a capped code shortens the session. Uncapped and code-free
      // checkouts keep the standard 24 hours.
      holdExpiresAt: code.maxRedemptions != null ? heldUntil : null,
    }
  })
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * End the payment pages of this member's earlier checkouts on this code, before
 * a new checkout takes their Hold over.
 *
 * A member holds one Redemption per code (§9), so a retry updates their own row
 * rather than taking a second place. But the earlier checkout's price already
 * has the discount in it: left payable, its payment would find the Hold gone to
 * the new checkout, consume nothing, and the member would have the discount on
 * two sales — and a Refund of either would hand the code back while the other
 * still used it. So each earlier session is expired at the provider first, and
 * the checkout being started now is the only one carrying the code.
 *
 * Race-free because the code's row is locked for the rest of the request (a
 * request is one transaction, so the lock outlives this savepoint): a checkout
 * started in another tab has either committed its Purchase, session id and
 * all, before this reads, or is waiting on the lock until this one is done.
 *
 * What the provider says decides the rest:
 * - expired now, or already expired: that page can take no payment;
 * - already complete: the member has paid with this code and the webhook is on
 *   its way, so this checkout is refused as a code they have used;
 * - anything else — a timeout, an outage: the earlier page is alive and
 *   unknown, so no second one is made beside it.
 *
 * Only Purchases opened in the last day are asked about: a provider session
 * lives 24 hours at most.
 */
async function endEarlierCheckouts(
  tx: Tx,
  tenantId: string,
  clientId: string,
  promoCodeId: string,
  productName: string,
): Promise<void> {
  await endEarlierPaynowPayments(tx, tenantId, clientId, promoCodeId, productName)
  const earlier = await tx
    .select({ id: purchases.id, checkoutSessionId: purchases.checkoutSessionId })
    .from(purchases)
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.clientId, clientId),
        eq(purchases.status, 'open'),
        isNotNull(purchases.checkoutSessionId),
        sql`${purchases.metadata}->>'promo_code_id' = ${promoCodeId}`,
        sql`${purchases.createdAt} > now() - interval '24 hours'`,
      ),
    )
  if (earlier.length === 0) return

  const stripe = await stripeForTenant(tenantId)
  const busy = (err: unknown, purchaseId: string, checkoutSessionId: string): never => {
    reportError(err, 'could not end an earlier checkout carrying the same Promo Code', {
      scope: 'promo-code',
      purchaseId,
      checkoutSessionId,
    })
    throw new ConflictError('checkout_session_busy', {
      message:
        'Your other payment page for this code is still open. Close it, wait a moment, and try again.',
    })
  }

  for (const { id, checkoutSessionId } of earlier) {
    const sessionId = checkoutSessionId!
    let status: string | null = null
    try {
      const ended = await outbound('stripe', 'checkout.sessions.expire', () =>
        stripe.checkout.sessions.expire(sessionId),
      )
      status = ended.status
    } catch (err) {
      // Stripe's answer for a session that is no longer open. Anything else is
      // about the call, and says nothing about the session.
      if ((err as { type?: unknown } | null)?.type !== 'StripeInvalidRequestError') {
        busy(err, id, sessionId)
      }
      // No longer open — which way it closed is the whole question.
      try {
        const session = await outbound('stripe', 'checkout.sessions.retrieve', () =>
          stripe.checkout.sessions.retrieve(sessionId),
        )
        status = session.status
      } catch (retrieveErr) {
        busy(retrieveErr, id, sessionId)
      }
    }
    if (status === 'complete') refuse('already_redeemed', productName)
    if (status !== 'expired') busy(new Error(`checkout session is ${status}`), id, sessionId)
  }
}

/**
 * The same rule for a checkout paid by the studio's PayNow QR, which has no
 * page at the provider to end. One the member has said they paid is a use of
 * the code, waiting on staff; one they have not is cancelled, so it can no
 * longer be submitted at the discount.
 */
async function endEarlierPaynowPayments(
  tx: Tx,
  tenantId: string,
  clientId: string,
  promoCodeId: string,
  productName: string,
): Promise<void> {
  const earlier = await tx
    .select({ id: paynowPayments.id, status: paynowPayments.status })
    .from(paynowPayments)
    .innerJoin(purchases, eq(purchases.id, paynowPayments.purchaseId))
    .where(
      and(
        eq(paynowPayments.tenantId, tenantId),
        eq(purchases.clientId, clientId),
        inArray(paynowPayments.status, ['awaiting', 'submitted']),
        sql`${purchases.metadata}->>'promo_code_id' = ${promoCodeId}`,
      ),
    )
    .for('update', { of: paynowPayments })
  if (earlier.some(p => p.status === 'submitted')) refuse('already_redeemed', productName)
  if (earlier.length === 0) return
  await tx
    .update(paynowPayments)
    .set({ status: 'cancelled' })
    .where(
      and(
        eq(paynowPayments.tenantId, tenantId),
        inArray(paynowPayments.id, earlier.map(p => p.id)),
      ),
    )
}

/** How long a paid PayNow Payment keeps its code's place while staff look for the money. */
const PAYNOW_REVIEW_DAYS = 14
const paynowReviewEnd = () => new Date(clockNow().getTime() + PAYNOW_REVIEW_DAYS * 24 * 60 * 60_000)

/**
 * Keep the member's place on a code while their PayNow Payment waits for staff.
 * Never refused, even when the Hold lapsed and the code has run out since: they
 * have already sent the discounted price, and a code one over its cap costs the
 * studio less than a member whose money it holds and staff cannot see.
 */
export const keepPromoCodeHold = (args: { tenantId: string; promoCodeId: string; clientId: string }): Promise<void> =>
  setHeldUntil(args, paynowReviewEnd())

/** Give the place back at once: the PayNow Payment it was kept for was rejected or cancelled. */
export const releasePromoCodeHold = (args: {
  tenantId: string
  promoCodeId: string
  clientId: string
}): Promise<void> => setHeldUntil(args, clockNow())

/**
 * Put the code back on a PayNow Payment whose place was given up: one staff
 * rejected or the member cancelled, that staff now confirm. Its price already
 * has the discount in it, so the member must not have the code anywhere else.
 * Refused when it was spent, or waits on staff, on another sale since; a newer
 * checkout still unpaid is ended, as a newer checkout ends an older one. Spent
 * and then refunded, it is the member's again, and is held afresh here (PRM-30).
 */
export async function reclaimPromoCodeHold(args: {
  tenantId: string
  promoCodeId: string
  clientId: string
  productName: string
  /** What the code took off this payment, for a Redemption made afresh. */
  discountSgd: string
}): Promise<void> {
  const { tenantId, promoCodeId, clientId, productName, discountSgd } = args
  await db.transaction(async tx => {
    // The lock a checkout takes, so the two take turns on the code.
    await tx
      .select({ id: promoCodes.id })
      .from(promoCodes)
      .where(and(eq(promoCodes.tenantId, tenantId), eq(promoCodes.id, promoCodeId)))
      .for(CODE_LOCK)
    const [live] = await tx
      .select({ status: promoCodeRedemptions.status })
      .from(promoCodeRedemptions)
      .where(
        and(
          eq(promoCodeRedemptions.tenantId, tenantId),
          eq(promoCodeRedemptions.promoCodeId, promoCodeId),
          eq(promoCodeRedemptions.clientId, clientId),
          ne(promoCodeRedemptions.status, 'refunded'),
        ),
      )
      .limit(1)
    if (live?.status === 'consumed') refuse('already_redeemed', productName)
    if (!live) {
      await tx
        .insert(promoCodeRedemptions)
        .values({ tenantId, promoCodeId, clientId, status: 'held', heldUntil: paynowReviewEnd(), discountSgd })
    }
    await endEarlierCheckouts(tx, tenantId, clientId, promoCodeId, productName)
  })
}

/**
 * Hold the code again for a PayNow Payment whose confirmation was undone. The
 * unwind handed it back as a Refund does, but the payment waits on staff at the
 * discounted price still, so its own Redemption goes back to Held, as
 * `keepPromoCodeHold` left it.
 */
export async function reholdPromoCode(tenantId: string, paymentIntentId: string): Promise<void> {
  await db
    .update(promoCodeRedemptions)
    .set({
      status: 'held',
      heldUntil: paynowReviewEnd(),
      consumedAt: null,
      stripePaymentIntentId: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(promoCodeRedemptions.tenantId, tenantId),
        eq(promoCodeRedemptions.stripePaymentIntentId, paymentIntentId),
        eq(promoCodeRedemptions.status, 'refunded'),
      ),
    )
}

async function setHeldUntil(
  args: { tenantId: string; promoCodeId: string; clientId: string },
  heldUntil: Date,
): Promise<void> {
  await db
    .update(promoCodeRedemptions)
    .set({ heldUntil, updatedAt: new Date() })
    .where(
      and(
        eq(promoCodeRedemptions.tenantId, args.tenantId),
        eq(promoCodeRedemptions.promoCodeId, args.promoCodeId),
        eq(promoCodeRedemptions.clientId, args.clientId),
        eq(promoCodeRedemptions.status, 'held'),
      ),
    )
}

/**
 * Payment succeeded — flip the Hold to Consumed and stamp the moment and the
 * payment intent. Only a `held` row moves, so a redelivered webhook cannot
 * rewrite a Redemption that is already Consumed.
 */
export async function consumePromoCodeHold(args: {
  tenantId: string
  promoCodeId: string
  clientId: string
  paymentIntentId: string
}): Promise<void> {
  const now = new Date()
  await db
    .update(promoCodeRedemptions)
    .set({
      status: 'consumed',
      consumedAt: now,
      stripePaymentIntentId: args.paymentIntentId,
      updatedAt: now,
    })
    .where(
      and(
        eq(promoCodeRedemptions.tenantId, args.tenantId),
        eq(promoCodeRedemptions.promoCodeId, args.promoCodeId),
        eq(promoCodeRedemptions.clientId, args.clientId),
        eq(promoCodeRedemptions.status, 'held'),
      ),
    )
}

/**
 * The Refund hands the Promo Code back (§14) — to the member's one-use limit and
 * to the code's pool at once.
 *
 * The row is **not** deleted: the ledger is the only evidence of a
 * buy-refund-buy loop, and deleting it would hide exactly the abuse this makes
 * possible. Nothing else changes — `occupiesPlace` already reads a refunded row
 * as neither Consumed nor still Held, so the place returns to the pool on its
 * own, and the member's limit only counts their own Consumed rows.
 *
 * Only a `consumed` row moves, so a redelivered `charge.refunded` is a no-op.
 */
export async function refundPromoCodeRedemption(
  tenantId: string,
  paymentIntentId: string,
): Promise<void> {
  await db
    .update(promoCodeRedemptions)
    .set({ status: 'refunded', updatedAt: new Date() })
    .where(
      and(
        eq(promoCodeRedemptions.tenantId, tenantId),
        eq(promoCodeRedemptions.stripePaymentIntentId, paymentIntentId),
        eq(promoCodeRedemptions.status, 'consumed'),
      ),
    )
}
