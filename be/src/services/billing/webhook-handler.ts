/**
 * Stripe webhook entry. Routes checkout-paid, charge.refunded and charge.dispute.* events.
 *
 * checkout.session.completed (paid at once) / checkout.session.async_payment_succeeded
 * (paid later, by a method that settles after the session completes):
 *   - insert stripe_payments row (pending → succeeded)
 *   - grant client_package (class or pt) OR insert workshop booking
 *   - trigger referral conversion check if applicable
 *
 * charge.refunded:
 *   - in full: the entire unwind, in ./refunds.ts
 *   - in part: the amount recorded for Finance, and nothing else (§14)
 *
 * charge.refund.updated:
 *   - a refund that failed is money the studio holds again, in ./failed-refunds.ts
 *
 * charge.dispute.created / .updated / .closed:
 *   - the hold on the package while it is open, and what losing it does, in ./disputes.ts
 */
import Stripe from 'stripe'
import { afterCommit, db, withTenant } from '../../db'
import { tenantForClient as routeToTenant, tenantForPaymentIntent } from '../../db/routing'
import { stripePayments } from '../../db/schema/ledger'
import { clients } from '../../db/schema/identity'
import { clientPackages } from '../../db/schema/packages'
import { and, eq, ne } from 'drizzle-orm'
import { type RetryPolicy } from '../../lib/outbound'
import { isRefundedInFull, latestCharge, methodPatch } from './payment-methods'
import { applyCrossLocationAddOn, grantPackage } from '../packages/purchase'
import { CorruptSoldTermsError, soldListPriceFromMetadata } from '../packages/sold-terms'
import { consumePromoCodeHold, refundPromoCodeRedemption } from '../packages/promo-redemption'
import { disputedIntent, isDisputeEvent, recordDispute } from './disputes'
import { isRefundUpdateEvent, recordFailedRefund, refundedIntent } from './failed-refunds'
import { bookings } from '../../db/schema/bookings'
import { now as clockNow } from '../../lib/clock'
import { amountPaidCents, amountReturnedCents } from './balance'
import { partsReturnedCents } from './part-refunds'
import { mailMoneyReturned, recordPartRefund, returnLatePayment, unwindRefund, unwindRefundForTenant } from './refunds'
import {
  markPurchaseAbandoned,
  openPurchase,
  paymentsForPurchase,
  purchaseById,
  recomputeBalance,
  takenByStudio,
  type PurchaseRow,
} from './purchases'
import { purchaseKindFor } from './checkout-session'
import { toCents, toSgd } from '../../shared/money'
import { bookWorkshopPaid, tierDaysClash } from '../workshops/book'
import { recordMerchOrder } from '../catalog/merch-orders'
import { createCorporateRequest } from '../corporate/requests'
import { issueReceipt } from '../receipts/issue'
import {
  sendCorporatePurchaseEmail,
  sendPackagePurchaseEmail,
  sendPurchaseReceiptEmail,
  sendWorkshopPurchaseEmail,
} from '../notifications/send-purchase-email'
import { logger, reportError } from '../../shared/logger'
import { AppError, ConflictError, NotFoundError } from '../../shared/errors'

/** The provider's own receipt for a payment (§13), off its latest charge. */
const receiptOf = (charge: Stripe.Charge | null): { receiptUrl?: string } =>
  // Absent rather than null, so a redelivery that comes back empty leaves the
  // receipt an earlier delivery already wrote.
  charge?.receipt_url ? { receiptUrl: charge.receipt_url } : {}

/**
 * The provider's own receipt for a payment (§13). `checkout.session.completed`
 * carries no charge object, so the intent is retrieved with its latest charge
 * expanded — that is the only place the receipt URL exists.
 *
 * Empty rather than throwing: the confirmation email falls back to the
 * account page, and a receipt lookup must never fail a delivered purchase.
 */
export async function receiptUrlPatch(
  tenantId: string,
  paymentIntentId: string,
  providerAccountId: string | null,
  retry?: RetryPolicy,
): Promise<{ receiptUrl?: string }> {
  return receiptOf(await latestCharge(tenantId, paymentIntentId, providerAccountId, retry))
}

/**
 * Who took a payment. For `stripe`, the account it is on. For `paynow` there is
 * none: the member paid the studio's own QR and staff confirmed the money. For
 * `manual` there is none either: staff took it, and say how.
 */
type PaymentSource =
  | { provider: 'stripe'; accountId: string }
  | { provider: 'paynow' }
  | { provider: 'manual'; method: ManualMethod | null }

type ManualMethod = 'card' | 'paynow' | 'cash' | 'bank_transfer'

/** A checkout whose money is in: a paid Stripe session, a PayNow Payment staff confirmed, or a sale staff added. */
export interface PaidCheckout {
  /** What was bought, as checkout wrote it. */
  metadata: Record<string, string>
  /** The provider's intent, or for money the studio took itself an id of this platform's own. */
  paymentIntentId: string
  /**
   * What **this payment** actually captured, which is not always the price of
   * what was bought; null where the provider did not say.
   *
   * The ledger records money, and a part payment is one card's worth of it; the
   * Purchase is what says the sale cost more. Writing the full price on a payment
   * row that took half of it would make the Balance read as settled on the first
   * card, and the grant would fire against money the studio does not have.
   */
  capturedSgd: string | null
  /** When it was paid, which is the day the sale belongs to: a delivery retried for days must not move it. */
  at: Date
  source: PaymentSource
}

/** The payment row's columns that say who took it, and when. Nothing else will say how money the studio took was paid. */
const takenBy = (source: PaymentSource, at: Date) =>
  source.provider === 'stripe'
    ? { createdAt: at, provider: source.provider, providerAccountId: source.accountId }
    : {
        createdAt: at,
        provider: source.provider,
        providerAccountId: null,
        method: source.provider === 'manual' ? source.method : 'paynow',
      }

/** The payment's charge at the provider. None for money the studio took itself, which no provider holds. */
const chargeOf = async (
  tenantId: string,
  paymentIntentId: string,
  source: PaymentSource,
  retry?: RetryPolicy,
): Promise<Stripe.Charge | null> =>
  source.provider === 'stripe' ? latestCharge(tenantId, paymentIntentId, source.accountId, retry) : null

/**
 * What a succeeded payment learns from its charge: the receipt, and how it was
 * paid. One retrieve for both — the method is on the same charge the
 * receipt is — and best-effort for both: a failed retrieve writes neither and
 * the payment is banked all the same.
 */
async function chargePatch(
  tenantId: string,
  paymentIntentId: string,
  /**
   * The account the intent lives on. Retrieved from *there* rather than from
   * wherever the studio sells today — a member finishing a checkout begun
   * before their studio moved holds an intent the studio's new key cannot see.
   */
  source: PaymentSource,
  retry?: RetryPolicy,
): Promise<Partial<typeof stripePayments.$inferInsert>> {
  const charge = await chargeOf(tenantId, paymentIntentId, source, retry)
  return { ...receiptOf(charge), ...methodPatch(charge) }
}

/**
 * Which Tenant a completed checkout belongs to.
 *
 * Read off the buyer, not off the session metadata. The provider calls this
 * endpoint with no tenant header and no way to be given one — its own hostname
 * carries none either — and a member belongs to exactly one studio, so the
 * `clients` row is the honest answer. It also survives sessions created before
 * this shipped, which metadata would not.
 *
 * **Throws** when the id names nobody, rather than returning quietly. By this
 * point money has been captured, and a silent return would leave no payment
 * row, no package, no email and a 200 back to the provider — a charge that
 * simply vanishes. Failing loudly makes the provider retry and puts the event
 * in front of a human. That is the opposite of the missing-metadata case above,
 * which returns silently because it means our own checkout never ran.
 */
async function tenantForClient(clientId: string): Promise<string> {
  const [row] = await db
    .select({ tenantId: clients.tenantId })
    .from(clients)
    .where(eq(clients.id, clientId))
    .limit(1)
  if (!row?.tenantId) {
    throw new NotFoundError('client_not_found', { clientId })
  }
  return row.tenantId
}

/**
 * Which Purchase this payment is evidence of part of. **Never null**:
 * the payment row's `purchase_id` is the only route from money to what the
 * money bought, so there is no shape of this that a payment may take.
 *
 * The session metadata is the normal answer. The payment row is the next one,
 * and it is not merely defensive: a checkout session created before Purchases
 * existed carries no `purchase_id`, but its payment row was given one by the
 * backfill (migration 0063), and without this that Purchase would sit `open`
 * with nothing paid while its payment succeeded — the one disagreement between
 * `amount_paid_sgd` and the ledger that this record exists to prevent.
 *
 * Failing both, one is opened here and closed by the recompute a moment later.
 * That is a session created before Purchases existed and completed after they did: one
 * payment for the whole sale, the only shape this system has ever taken, and
 * the same Purchase the backfill would have given it.
 *
 * A `purchase_id` that names nothing is the one case that does **not** get
 * that: it is far likelier to be a routing bug — the wrong Tenant's context —
 * than a legacy session, and minting a second sale record for money that
 * already has one is worse than failing. It throws, so the provider retries and
 * a human sees it.
 *
 * **The Purchase found is held** for the rest of the delivery (`FOR UPDATE`),
 * before this payment's row is written, and squared with the provider first
 * (`withReturnsHeard`). A refund unwinding it at the same moment then goes
 * wholly before this delivery or wholly after it, so the status and the
 * Balance decided below are never decided on a copy the refund has since
 * changed (RFD-23).
 */
async function purchaseForPayment(
  tenantId: string,
  meta: Record<string, string>,
  paymentIntentId: string,
  fallback: { clientId: string; amountSgd: string },
  at: Date,
  retry?: RetryPolicy,
): Promise<PurchaseRow> {
  if (meta.purchase_id) {
    const named = await purchaseById(tenantId, meta.purchase_id, { lock: true })
    if (!named) throw new NotFoundError('purchase_not_found', { purchaseId: meta.purchase_id })
    return withReturnsHeard(tenantId, named, paymentIntentId, at, retry)
  }
  const [row] = await db
    .select({ purchaseId: stripePayments.purchaseId })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.paymentIntentId, paymentIntentId),
      ),
    )
    .limit(1)
  if (row?.purchaseId) {
    const recorded = await purchaseById(tenantId, row.purchaseId, { lock: true })
    if (recorded) return withReturnsHeard(tenantId, recorded, paymentIntentId, at, retry)
  }
  return openPurchase({
    tenantId,
    clientId: fallback.clientId,
    kind: purchaseKindFor(meta),
    totalCents: toCents(fallback.amountSgd),
    metadata: meta,
    // A session from before Purchases existed never said what was in it line
    // by line, and nothing here can say it now.
    lines: [],
  })
}

/**
 * The Purchase as it stands once every return the provider has made on it is
 * heard — before this payment is counted towards it (RFD-23).
 *
 * The lock in `purchaseForPayment` puts this delivery and a refund's in turn,
 * but not always in the order the money moved: a studio can return a card from
 * the provider's dashboard and the member pay the rest on their Resume page a
 * moment later, and the payment's delivery be the one that reaches here first.
 * Counting the returned card would then settle the Balance and grant against
 * money the studio no longer holds. So each other payment this open Purchase
 * still counts is read back from the provider, and one given back in full is
 * unwound here as its own `charge.refunded` would unwind it — before this
 * payment's row exists, exactly as it was when the card went back. A Purchase
 * left holding nothing closes Abandoned, and this payment lands on it late and
 * is returned (`settleAndMayGrant`); the refund's own delivery, when it comes,
 * finds it done.
 *
 * Only an open Purchase, and only the payments it counts: a settled one has
 * granted already, and its refund is the unwind's to make. A read that fails
 * counts the payment as held, as the charge lookup does everywhere here.
 */
async function withReturnsHeard(
  tenantId: string,
  purchase: PurchaseRow,
  paymentIntentId: string,
  at: Date,
  retry: RetryPolicy | undefined,
): Promise<PurchaseRow> {
  if (purchase.status !== 'open') return purchase
  const others = (await paymentsForPurchase(tenantId, purchase.id)).filter(
    p => p.status === 'succeeded' && p.paymentIntentId !== paymentIntentId,
  )
  let heard = false
  for (const payment of others) {
    const charge = await latestCharge(tenantId, payment.paymentIntentId, payment.providerAccountId, retry)
    if (!charge || !isRefundedInFull(charge)) continue
    // Dated before this payment, which may settle the Purchase on its own date:
    // a card given back before the sale settled was never part of it.
    await unwindRefundForTenant(payment.paymentIntentId, { at: new Date(at.getTime() - 1) })
    heard = true
  }
  return heard ? ((await purchaseById(tenantId, purchase.id)) ?? purchase) : purchase
}

/**
 * Write this payment against its Purchase, and say whether the grant may go on.
 *
 * It answers a question and it writes — deliberately, and in that order: the
 * amount paid is recomputed from the payment rows (never added to, which a
 * provider redelivery would double), and only then is the Balance compared with
 * zero. Every branch below asks exactly this before it delivers anything, so
 * **nothing is granted while a Balance is outstanding** is one call rather than
 * a rule each of the four product kinds has to remember.
 *
 * When it answers false the payment is banked here rather than after a grant,
 * because no grant is coming — and a row left `pending` forever would be money
 * the next recompute could not see. On the settling payment the flip stays
 * where it was, after the grant, which is what makes a crash between the two
 * recoverable by the provider's next redelivery.
 *
 * **Nothing is granted on a charge the provider says was given back.** A
 * studio can refund from the provider's dashboard while this payment's first
 * delivery is failing, and that `charge.refunded` finds no payment row and
 * returns (`unwindRefund`) — so a later redelivery, or the confirmation page's
 * `sync-session`, would grant against money already returned. The charge is
 * read first, and one refunded in full is recorded as refunded and unwound
 * here, the same unwind its own event would have run: the payment is
 * `refunded` and an ungranted Purchase closes Abandoned. A charge that cannot
 * be read is not taken for refunded — the lookup is best-effort, as the
 * receipt and the method are (PAY-22), and a grant that lands before its
 * refund is unwound by the refund's own event.
 *
 * **The sale's Promo Code Hold is consumed here, and only for a Purchase still
 * live** (PRM-21). The Hold is the member's one row for the code, not this
 * Purchase's: a late payment on a closed Purchase that consumed it would take
 * the Hold of the member's newer Purchase, and the unwind that returns the
 * late payment stops at the closed Purchase without handing it back.
 *
 * Answers null when nothing may be granted, and otherwise the charge it read,
 * so a grant that locks what others wait for need not ask the provider again.
 */
async function settleAndMayGrant(
  tenantId: string,
  purchase: PurchaseRow,
  paymentIntentId: string,
  source: PaymentSource,
  at: Date,
  retry?: RetryPolicy,
  promoCodeHold?: { promoCodeId: string; clientId: string } | null,
): Promise<{ charge: Stripe.Charge | null } | null> {
  const charge = await chargeOf(tenantId, paymentIntentId, source, retry)
  if (charge && isRefundedInFull(charge)) {
    await unwindRefundForTenant(paymentIntentId)
    return null
  }

  // A Purchase a Refund has already closed grants nothing more, and money
  // landing on it — a Resume page paid on while the studio refunded from the
  // provider's dashboard — goes back with that Refund (RFD-21): recorded, then
  // returned, rather than banked against a sale no screen lists.
  if (purchase.status === 'refunded' || purchase.status === 'abandoned') {
    await bankPayment(tenantId, paymentIntentId, { ...receiptOf(charge), ...methodPatch(charge) })
    await returnLatePayment(tenantId, purchase.id, paymentIntentId)
    return null
  }

  // **At the FIRST payment, not at settlement**. The price a Promo Code
  // cut is already frozen on the Purchase, so a member paying with two cards is
  // paying the discounted price whatever happens next; leaving the Redemption
  // Held until the second card would let its Hold lapse and put a capped code's
  // place back in the pool while somebody was mid-purchase at the discounted
  // price. It only ever touches a Held row, so the second payment's delivery
  // finds nothing to do.
  if (promoCodeHold) await consumePromoCodeHold({ tenantId, ...promoCodeHold, paymentIntentId })

  const { settled } = await recomputeBalance(tenantId, purchase, paymentIntentId, at)
  if (settled) return { charge }

  // Each part of a Part Payment is its own charge, so each keeps its own method.
  await bankPayment(tenantId, paymentIntentId, { ...receiptOf(charge), ...methodPatch(charge) })
  return null
}

/**
 * A grant refused because the Purchase's stored terms are corrupt: one error
 * line naming the Purchase, what was being granted and the key at fault, for a
 * human to repair the record by hand. The error goes on up, so the delivery
 * answers 500 and the provider redelivers.
 */
function reportCorruptTerms(err: unknown, context: Record<string, string>): void {
  if (!(err instanceof CorruptSoldTermsError)) return
  logger.error(
    { ...context, key: err.key, value: err.value ?? null, reason: err.reason },
    'stripe-webhook: a sale granted nothing because its frozen terms are corrupt, repair the Purchase and let the provider redeliver',
  )
}

/**
 * Give back a sale whose money arrived and whose grant was then refused. These
 * grants are refused this way:
 *  - a Trial Pass paid for on a second checkout the member opened before the
 *    first one granted (PKG-43). Eligibility is asked when checkout starts, so
 *    two can be open at once, and the one-trial index refuses the second grant;
 *  - a workshop place whose tier was removed before the payment landed (WSP-27);
 *  - a workshop place whose last seat went before the payment landed (WSP-43);
 *  - a workshop place whose workshop was cancelled before it landed (WSP-63);
 *  - a workshop place for a member who already holds one there, paid for on a
 *    second checkout opened before the first one was booked (WSP-65);
 *  - a Cross-Location Add-On for a plan that already carries one, paid for on a
 *    second checkout opened before the first one granted (PAY-102);
 *  - a Cross-Location Add-On for a plan refunded, being refunded or removed
 *    before the payment landed (PAY-116, PAY-130, PAY-129).
 *
 * The unwind that each `charge.refunded` runs stops at the closed Purchase, so
 * the Promo Code is handed back here rather than there, and the member is told
 * here: once, by the delivery that closed it (WSP-46).
 *
 * Never for money the studio took itself (`takenByStudio`): nothing here can
 * send that back, so the refusal goes up to the staff member confirming the
 * payment or adding the package, and nothing is recorded.
 */
async function returnRefusedSale(
  tenantId: string,
  purchase: PurchaseRow,
  paymentIntentId: string,
  source: PaymentSource,
  retry: RetryPolicy | undefined,
): Promise<void> {
  await bankPayment(tenantId, paymentIntentId, await chargePatch(tenantId, paymentIntentId, source, retry))
  const closedHere = await markPurchaseAbandoned(tenantId, purchase.id)
  const payments = await paymentsForPurchase(tenantId, purchase.id)
  for (const payment of payments) {
    if (payment.status !== 'succeeded') continue
    await refundPromoCodeRedemption(tenantId, payment.paymentIntentId)
    await returnLatePayment(tenantId, purchase.id, payment.paymentIntentId)
  }
  if (closedHere) {
    const paidCents = amountPaidCents(payments) + amountReturnedCents(payments)
    await mailMoneyReturned(tenantId, purchase, toSgd(paidCents - partsReturnedCents(payments)))
  }
}

/**
 * Bank the payment: mark it `succeeded` and write whatever the caller learned
 * along the way — the receipt URL, the package or booking it delivered.
 *
 * **Never over a refund.** The provider redelivers `checkout.session.completed`
 * for days, and the confirmation page's `sync-session` fallback replays it by
 * hand; a session whose charge was refunded still reports itself paid. Without
 * the predicate that replay would flip a refunded payment back to `succeeded`,
 * which is the column that says what a Refund still has to return —
 * so a refunded plan would offer its Refund button again and reach the provider
 * for money already given back.
 */
async function bankPayment(
  tenantId: string,
  paymentIntentId: string,
  patch: Partial<typeof stripePayments.$inferInsert> = {},
): Promise<void> {
  await db
    .update(stripePayments)
    .set({ status: 'succeeded', ...patch })
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.paymentIntentId, paymentIntentId),
        ne(stripePayments.status, 'refunded'),
      ),
    )
}

async function bankedByConcurrentDelivery(tenantId: string, paymentIntentId: string): Promise<boolean> {
  const [locked] = await db
    .select({ status: stripePayments.status })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.paymentIntentId, paymentIntentId),
      ),
    )
    .for('update')
  return locked?.status === 'succeeded'
}

/** The payment this system already recorded for an intent, within its Tenant. */
async function existingPayment(tenantId: string, paymentIntentId: string) {
  const [row] = await db
    .select({ status: stripePayments.status })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        eq(stripePayments.paymentIntentId, paymentIntentId),
      ),
    )
    .limit(1)
  return row
}

/**
 * Route the event to its studio, then handle it.
 *
 * A provider webhook is the one entry point with no tenant to read: one
 * endpoint, a hostname carrying none, and a signed body naming a client and an
 * intent. With the tenant policies live (migration 0033) the handler below
 * cannot find its own way — every query it makes is refused until a context is
 * open — so the single cross-tenant question is asked through the owner-owned
 * resolver and everything else runs inside the answer.
 *
 * `charge.refunded` is deliberately NOT wrapped here: `unwindRefund` routes
 * itself off the payment intent, because the same unwind is reached from the
 * portal's refund button and from the provider's dashboard, and it has to land
 * in the same studio either way.
 *
 * `retry` is for vendor calls made while handling the event. The webhook passes
 * one; the member's confirmation page, which reaches here on a request, does not.
 */
/**
 * Which studio does this event's body name, or null when it names none this
 * system can place.
 *
 * Every routing key the handler below uses, asked once and in one place, so the
 * ownership check and the work cannot disagree about whose event this is. Both
 * questions go through the owner-owned resolvers (migrations 0034 and 0043),
 * because a webhook has no Tenant context to read across.
 */
async function tenantNamedByEvent(event: Stripe.Event, expectedTenantId: string): Promise<string | null> {
  if (isCheckoutPaidEvent(event)) {
    const clientId = (event.data.object as Stripe.Checkout.Session).metadata?.client_id
    return clientId ? routeToTenant(clientId) : null
  }
  if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge
    const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : null
    return intentId ? tenantForPaymentIntent(intentId, charge.metadata?.tenant_id ?? null) : null
  }
  if (isDisputeEvent(event.type)) {
    // A Dispute carries no metadata of ours, so the studio whose endpoint it
    // arrived on is what picks between two holding the one intent.
    const intentId = disputedIntent(event.data.object as Stripe.Dispute)
    return intentId ? tenantForPaymentIntent(intentId, expectedTenantId) : null
  }
  if (isRefundUpdateEvent(event.type)) {
    const intentId = refundedIntent(event.data.object as Stripe.Refund)
    return intentId ? tenantForPaymentIntent(intentId, expectedTenantId) : null
  }
  return null
}

/**
 * The events that say a checkout's money may have arrived (Stripe's Checkout
 * fulfilment guide). `checkout.session.completed` fires when the member leaves
 * the hosted page, which for an asynchronous method is before the money has
 * arrived — its `payment_status` is then `unpaid`, and the provider sends
 * `checkout.session.async_payment_succeeded` once it has. Both carry the same
 * session, metadata and all, so both run the one fulfilment path; its
 * idempotency guard makes whichever lands second a no-op.
 *
 * `checkout.session.async_payment_failed` is not subscribed to: an unpaid
 * session has written nothing and granted nothing, so there is nothing to undo.
 * Its Purchase stays open and its Promo Code Hold lapses, as for a checkout the
 * member walked away from.
 */
function isCheckoutPaidEvent(event: Stripe.Event): boolean {
  return (
    event.type === 'checkout.session.completed' ||
    event.type === 'checkout.session.async_payment_succeeded'
  )
}

/**
 * A full refund of a charge this studio's own checkout took, whose payment is
 * not recorded yet (RFD-26).
 *
 * A late payment is given back inside the delivery that records it
 * (`returnLatePayment`), so the provider can send its `charge.refunded` before
 * that delivery commits. The unwind finds no payment row then and does nothing,
 * and a 200 would tell the provider not to send it again: the payment would
 * stay `succeeded` for money that went back. The charge carries the studio its
 * checkout wrote, so a refund of this studio's own money is asked to come
 * again; the route answers 503 with a warning, which is not an alert.
 */
export class RefundAheadOfPayment extends Error {
  constructor(readonly paymentIntentId: string) {
    super(`charge.refunded for ${paymentIntentId} arrived before its payment was recorded`)
  }
}

/**
 * Refuse an event that arrived on one studio's endpoint and names another.
 *
 * The signature already established which studio sent this; this establishes
 * that the body agrees. They can only disagree if a studio's own endpoint
 * received an event belonging to somebody else's members — which, since a
 * studio holds its own signing secret, is a delivery it could have minted
 * itself. Without this, one studio's secret would be enough to unwind a
 * *different* studio's purchase, refund row and entitlements.
 *
 * A `null` name is not a mismatch: it is an event this system cannot place at
 * all, which the handlers below already treat as a silent no-op or a loud
 * `client_not_found`. Refusing it here would only change which error a human
 * reads.
 */
export function refuseWrongTenant(
  named: string | null,
  expectedTenantId: string | undefined,
  context: Record<string, unknown>,
): void {
  if (!expectedTenantId || !named || named === expectedTenantId) return
  throw new NotFoundError('webhook_tenant_mismatch', { ...context, expectedTenantId, named })
}

export async function handleStripeEvent(
  event: Stripe.Event,
  /**
   * The studio whose endpoint this delivery arrived on — or, for the
   * member's confirmation page, whose own key the session was read back with.
   * Either way the provider has already proved *whose* event this is, and a
   * body that routes to a different studio is not one this may act on.
   *
   * Required: there is no platform-wide shared endpoint, where the body was the
   * only thing that named a studio.
   */
  expectedTenantId: string,
  /**
   * The account the money in this event is on — the one that **signed**
   * the delivery, or the one the confirmation page read the session from.
   *
   * It comes from the signature check rather than from a fresh reading of the
   * studio's credentials, because the signature is where it was proved: the
   * secret that verified this body is that account's secret. Reading the
   * credentials here instead would be an unproved second answer to a question
   * already settled, and it would stamp the wrong account on a payment made
   * while credentials were being changed — leaving money nobody can refund.
   */
  providerAccountId: string,
  /**
   * `retry` is for vendor calls made while handling the event. The webhook
   * passes one; the member's confirmation page, which reaches here on a
   * request, does not.
   */
  { retry }: { retry?: RetryPolicy } = {},
): Promise<void> {
  // Every event type, not merely the one that grants: a refund unwinds a
  // purchase, and a studio able to unwind its neighbour's is the same breach
  // read backwards.
  const named = await tenantNamedByEvent(event, expectedTenantId)
  refuseWrongTenant(named, expectedTenantId, { eventId: event.id, eventType: event.type })

  // When it happened, not when it reached us: a delivery retried for days must
  // not move the money into another month.
  const at = event.created ? new Date(event.created * 1000) : new Date()
  if (event.type === 'charge.refunded') {
    return deliver({ refunded: event.data.object as Stripe.Charge, at }, expectedTenantId, retry)
  }
  if (isDisputeEvent(event.type)) {
    return recordDispute(event.type, event.data.object as Stripe.Dispute, expectedTenantId, at)
  }
  if (isRefundUpdateEvent(event.type)) {
    return recordFailedRefund(event.data.object as Stripe.Refund, expectedTenantId, at)
  }
  if (!isCheckoutPaidEvent(event)) return

  const session = event.data.object as Stripe.Checkout.Session
  // The member finished the hosted page but the money has not arrived — an
  // asynchronous method still settling. Nothing is recorded or granted until
  // `checkout.session.async_payment_succeeded` says it has. `no_payment_required`
  // is fulfilled like `paid`.
  if (session.payment_status === 'unpaid') {
    logger.info(
      { eventId: event.id, eventType: event.type, sessionId: session.id },
      'stripe-webhook: checkout completed unpaid, waiting for the async payment',
    )
    return
  }
  const clientId = (session.metadata ?? {}).client_id
  // No client id means our own checkout never ran — the same silent return the
  // per-kind branches below make on missing metadata.
  if (!clientId) return
  // A sale some other studio started. The provider tells every endpoint on an
  // account about every payment, so when one account backs this studio and
  // someone else's checkout — the same studio on another deployment — this
  // endpoint is handed sales it never began, for members it has never had.
  // Checkout stamps the studio that began it; one that is not this one is not
  // this endpoint's money, and failing on it would only make the provider retry
  // a delivery that can never succeed here. A session with no stamp predates it
  // and falls through to the loud path.
  const startedBy = session.metadata?.tenant_id
  if (!named && startedBy && startedBy !== expectedTenantId) {
    logger.info(
      { eventId: event.id, expectedTenantId, startedBy },
      'stripe-webhook: checkout begun by another studio, ignored',
    )
    return
  }
  // By this point money has been captured. A charge whose member we cannot place
  // must land in front of a human, not vanish — see `tenantForClient` below.
  if (!named) throw new NotFoundError('client_not_found', { clientId })

  const paid: PaidCheckout = {
    metadata: session.metadata ?? {},
    // The session's own id where the intent is not resolved yet.
    paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.id,
    // The provider's own figure for the session, which needs no trusting: it is
    // what the charge was, not what our metadata hoped it would be.
    capturedSgd: session.amount_total == null ? null : (session.amount_total / 100).toFixed(2),
    at,
    source: { provider: 'stripe', accountId: providerAccountId },
  }
  // The delivery's own outermost transaction. What it registers with
  // `afterCommit` — the member's email — runs only once this has committed: a
  // delivery that failed part-way rolled back, and must not have mailed anyone
  // about a request that does not exist; its retry sends instead. A failed
  // send is reported, never thrown: failing the delivery now would only make
  // the provider retry one that finds nothing left to do.
  await withTenant(named, () => deliver({ paid }, expectedTenantId, retry))
}

/**
 * Record a PayNow Payment staff confirmed, and grant what it bought: the same
 * steps a paid card checkout takes, so the Balance, the Receipt, the email and
 * Finance cannot tell the two apart. Runs in the caller's transaction. A grant
 * that is refused throws, and the caller's rollback leaves nothing recorded.
 */
export function deliverPaynowPayment(
  tenantId: string,
  paid: Omit<PaidCheckout, 'source' | 'at'>,
): Promise<void> {
  return deliver({ paid: { ...paid, at: clockNow(), source: { provider: 'paynow' } } }, tenantId, undefined)
}

/**
 * The same, for a package, a workshop place, Merch or a Cross-Location Add-On
 * staff add from the member's page having taken the money themselves
 * (`packages/staff-sale.ts`, `workshops/staff-sale.ts`, `catalog/merch-staff-sale.ts`,
 * `packages/adjust.ts`): `method` is how they say it was paid, null where they
 * did not. Runs in the caller's transaction, and a refused grant throws, as above.
 */
export function deliverStaffSale(
  tenantId: string,
  paid: Omit<PaidCheckout, 'source' | 'at'>,
  method: ManualMethod | null,
): Promise<void> {
  return deliver({ paid: { ...paid, at: clockNow(), source: { provider: 'manual', method } } }, tenantId, undefined)
}

/** What a delivery is about: a checkout whose money is in, or a charge the provider gave back. */
type Delivery = { paid: PaidCheckout } | { refunded: Stripe.Charge; at: Date }

async function deliver(
  delivery: Delivery,
  expectedTenantId: string,
  retry: RetryPolicy | undefined,
): Promise<void> {
  if ('paid' in delivery) {
    const { metadata: meta, paymentIntentId, capturedSgd, source, at } = delivery.paid
    const kind = meta.kind as string | undefined

    if (kind === 'class_package' || kind === 'pt_package') {
      const packageId = meta.package_id
      const clientId = meta.client_id
      if (!packageId || !clientId) return
      const tenantId = await tenantForClient(clientId)

      const amountSgd = meta.amount_sgd ?? capturedSgd ?? '0.00'
      // The Add-On bought in the same session (§5): its own money, written into
      // its own column on the plan in the same insert. The plan's amount and the
      // Add-On's amount together are the charge, with no overlap.
      const crossLocationSgd = meta.cross_location_sgd || null
      const chargedSgd = (
        (Math.round(Number(amountSgd) * 100) + Math.round(Number(crossLocationSgd ?? 0) * 100)) /
        100
      ).toFixed(2)

      // Idempotency — skip if we already processed this payment intent
      const existing = await existingPayment(tenantId, paymentIntentId)
      if (existing?.status === 'succeeded') return

      const purchase = await purchaseForPayment(tenantId, meta, paymentIntentId, {
        clientId,
        amountSgd: chargedSgd,
      }, at, retry)

      // Insert the stripe_payments row (we now have the confirmed PaymentIntent ID)
      if (!existing) {
        await db.insert(stripePayments).values({
          tenantId,
          paymentIntentId,
          purchaseId: purchase.id,
          // The ledger records what THIS session charged; the split across the
          // plan and its Add-On lives on the plan, and the price of the whole
          // sale lives on the Purchase.
          amountSgd: capturedSgd ?? chargedSgd,
          kind: kind === 'class_package' ? 'class_package' : 'pt_package',
          clientId,
          ...takenBy(source, at),
          status: 'pending',
        }).onConflictDoNothing()
      }

      const promoCodeId = meta.promo_code_id || null

      // A sale paid in full at the first attempt clears here and carries on to
      // the grant. A part payment stops, having banked its money and granted
      // nothing.
      //
      // In one savepoint with the grant, so a grant refused for a Trial Pass
      // the member already holds (PKG-43) leaves the Purchase as the settle
      // found it, to be given back.
      let granted: { clientPackageId: string } | null
      try {
        granted = await db.transaction(async () => {
          const hold = promoCodeId ? { promoCodeId, clientId } : null
          if (!(await settleAndMayGrant(tenantId, purchase, paymentIntentId, source, at, retry, hold))) return null
          return grantPackage(tenantId, {
            clientId,
            purchaseId: purchase.id,
            amountSgd,
            packageKind: kind === 'class_package' ? 'class' : 'pt',
            packageId,
            appliedPromotionId: meta.applied_promotion_id || null,
            appliedPromoCodeId: promoCodeId,
            // Home Location for an Unlimited Plan (§1). Checkout puts it on
            // the session; this only carries it through.
            locationId: meta.location_id || null,
            // The instructor the member picked for an Instructor-Bound PT package.
            // Checkout put it on the session and refused the purchase if it
            // was wrong; this only carries it through.
            instructorId: meta.instructor_id || null,
            crossLocationPaidSgd: crossLocationSgd,
            // The money is in: an archive or an edit since checkout cannot
            // refuse it or change what it grants.
            alreadySold: { metadata: purchase.metadata as Record<string, string> },
            soldAt: at,
          })
        })
      } catch (err) {
        reportCorruptTerms(err, { purchaseId: purchase.id, packageId })
        if (takenByStudio(source.provider)) throw err
        if (!(err instanceof ConflictError && err.code === 'trial_already_used')) throw err
        await returnRefusedSale(tenantId, purchase, paymentIntentId, source, retry)
        return
      }
      if (!granted) return

      // Mark the payment succeeded + link the granted package so a second
      // delivery (webhook AND sync-session both fire in local dev) short-circuits
      // at the `status === 'succeeded'` guard above instead of double-granting.
      // The provider's receipt URL lands in the same write, kept as evidence,
      // and so does how it was paid, which the Receipt below prints.
      await bankPayment(tenantId, paymentIntentId, {
        clientPackageId: granted.clientPackageId,
        ...(await chargePatch(tenantId, paymentIntentId, source, retry)),
      })

      // The studio's Receipt for the sale, in this same
      // transaction, so the sale and its Receipt commit or roll back together.
      // After the payment is banked: the Receipt prints how it was paid —
      // every payment, when a Part Payment is what settled it. Idempotent, so
      // a redelivery or the confirmation page's fallback finds the one issued.
      const { issued } = await issueReceipt(db, tenantId, purchase.id)

      // One confirmation per purchase, carrying its Receipt, however
      // many times the provider retries: only the delivery that issued the
      // Receipt sends, once it has committed (`afterCommit`). The helper
      // cannot throw.
      if (issued) afterCommit(() => sendPackagePurchaseEmail(tenantId, granted.clientPackageId))
      return
    }

    // A Cross-Location Add-On bought on its own, against a plan the member
    // already holds (§5). No package is granted: the money fills a column on the
    // named plan. The plan's `purchase_id` is already taken by the plan's own
    // sale, so this payment sits in the ledger under a Purchase of its own,
    // pointing at the plan — `client_package_id` is what makes it findable.
    if (kind === 'cross_location_add_on') {
      const clientPackageId = meta.client_package_id
      const clientId = meta.client_id
      if (!clientPackageId || !clientId) return
      const tenantId = await tenantForClient(clientId)

      const amountSgd = meta.amount_sgd ?? capturedSgd ?? '0.00'

      const existing = await existingPayment(tenantId, paymentIntentId)
      if (existing?.status === 'succeeded') return

      const purchase = await purchaseForPayment(tenantId, meta, paymentIntentId, {
        clientId,
        amountSgd,
      }, at, retry)

      if (!existing) {
        // A complimentary plan can be removed while its Add-On is being paid for.
        // The money is recorded all the same, against no plan, and given back
        // below (PAY-129).
        const [plan] = await db
          .select({ id: clientPackages.id })
          .from(clientPackages)
          .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
          .limit(1)
        await db
          .insert(stripePayments)
          .values({
            tenantId,
            paymentIntentId,
            purchaseId: purchase.id,
            amountSgd: capturedSgd ?? amountSgd,
            // The Add-On extends an Unlimited Plan, which is a class package.
            // The enum gains no fourth arm for it — Add-On revenue is read off
            // `client_packages.cross_location_paid_sgd`, not off this row (§15).
            kind: 'class_package',
            clientId,
            clientPackageId: plan?.id ?? null,
            ...takenBy(source, at),
            status: 'pending',
          })
          .onConflictDoNothing()
      }

      // This same payment, delivered twice at once: the other delivery filled the
      // column, so finding it filled is not a second payment.
      if (await bankedByConcurrentDelivery(tenantId, paymentIntentId)) return

      // In one savepoint with the grant, as a plan's is: an Add-On refused
      // because the plan already carries one (two sessions were open at once and
      // this one lost), or because the plan was refunded meanwhile, leaves the
      // Purchase as the settle found it, to be given back.
      try {
        const granted = await db.transaction(async () => {
          if (!(await settleAndMayGrant(tenantId, purchase, paymentIntentId, source, at, retry))) return false
          if (!(await applyCrossLocationAddOn(tenantId, clientId, clientPackageId, amountSgd))) {
            throw new ConflictError('cross_location_already_added')
          }
          return true
        })
        if (!granted) return
      } catch (err) {
        if (takenByStudio(source.provider)) throw err
        const refused = ['cross_location_already_added', 'cross_location_plan_not_live']
        if (!(err instanceof AppError && refused.includes(err.code))) throw err
        await returnRefusedSale(tenantId, purchase, paymentIntentId, source, retry)
        return
      }

      await bankPayment(tenantId, paymentIntentId, {
        clientPackageId,
        ...(await chargePatch(tenantId, paymentIntentId, source, retry)),
      })
      // The sale's Receipt, once its payment is banked — as for a plan.
      const { issued } = await issueReceipt(db, tenantId, purchase.id)
      // An Add-On grants no package, so it has no confirmation of its own: its
      // email is the Receipt, from the delivery that issued it, once
      // that delivery has committed. The sender reports and swallows.
      if (issued) afterCommit(() => sendPurchaseReceiptEmail(tenantId, purchase.id))
      return
    }

    // Merch. Nothing is granted and nothing is booked: the money is recorded and
    // the order becomes the line in the member's purchase history that the studio
    // hands the item over against.
    if (kind === 'merch') {
      const merchId = meta.merch_id
      const clientId = meta.client_id
      if (!merchId || !clientId) return
      const tenantId = await tenantForClient(clientId)

      const amountSgd = meta.amount_sgd ?? capturedSgd ?? '0.00'

      const existing = await existingPayment(tenantId, paymentIntentId)
      if (existing?.status === 'succeeded') return

      const purchase = await purchaseForPayment(tenantId, meta, paymentIntentId, {
        clientId,
        amountSgd,
      }, at, retry)

      if (!existing) {
        await db
          .insert(stripePayments)
          .values({
            tenantId,
            paymentIntentId,
            purchaseId: purchase.id,
            amountSgd: capturedSgd ?? amountSgd,
            kind: 'merch',
            clientId,
            ...takenBy(source, at),
            status: 'pending',
          })
          .onConflictDoNothing()
      }

      if (!(await settleAndMayGrant(tenantId, purchase, paymentIntentId, source, at, retry))) return

      await recordMerchOrder({
        // One staff sold takes its Purchase's id (`catalog/merch-staff-sale.ts`).
        id: source.provider === 'manual' ? purchase.id : undefined,
        tenantId,
        clientId,
        merchId,
        title: meta.merch_title || 'Merch',
        amountSgd,
        paymentIntentId,
        soldAt: at,
      })

      await bankPayment(
        tenantId,
        paymentIntentId,
        await chargePatch(tenantId, paymentIntentId, source, retry),
      )
      // The sale's Receipt, once its payment is banked — as for a plan.
      const { issued } = await issueReceipt(db, tenantId, purchase.id)
      // Merch has no confirmation of its own: its email is the Receipt,
      // sent as the Add-On's is.
      if (issued) afterCommit(() => sendPurchaseReceiptEmail(tenantId, purchase.id))
      return
    }

    // A corporate package (be-client § Corporate branch). No credits: the
    // one pending Corporate Request this makes is the whole of what was bought,
    // and the studio settles the rest with the member over WhatsApp.
    if (kind === 'corporate_package') {
      const packageId = meta.package_id
      const clientId = meta.client_id
      if (!packageId || !clientId) return
      const tenantId = await tenantForClient(clientId)

      const amountSgd = meta.amount_sgd ?? capturedSgd ?? '0.00'

      const existing = await existingPayment(tenantId, paymentIntentId)
      if (existing?.status === 'succeeded') return

      const purchase = await purchaseForPayment(tenantId, meta, paymentIntentId, {
        clientId,
        amountSgd,
      }, at, retry)

      if (!existing) {
        await db
          .insert(stripePayments)
          .values({
            tenantId,
            paymentIntentId,
            purchaseId: purchase.id,
            amountSgd: capturedSgd ?? amountSgd,
            kind: 'corporate_package',
            clientId,
            ...takenBy(source, at),
            status: 'pending',
          })
          .onConflictDoNothing()
      }

      if (await bankedByConcurrentDelivery(tenantId, paymentIntentId)) return

      if (!(await settleAndMayGrant(tenantId, purchase, paymentIntentId, source, at, retry))) return

      const { corporateRequestId } = await createCorporateRequest(tenantId, {
        clientId,
        corporatePackageId: packageId,
        purchaseId: purchase.id,
      })

      await bankPayment(
        tenantId,
        paymentIntentId,
        await chargePatch(tenantId, paymentIntentId, source, retry),
      )
      // The sale's Receipt, once its payment is banked — as for a plan.
      const { issued } = await issueReceipt(db, tenantId, purchase.id)

      // Step 5: one confirmation, carrying the Receipt, from the
      // delivery that issued it — a redelivery stopped at the `succeeded` guard
      // above, and one that got past it finds the Receipt already issued. Sent
      // once the delivery has committed (`afterCommit`); the sender reports
      // and swallows.
      if (issued) afterCommit(() => sendCorporatePurchaseEmail(tenantId, corporateRequestId, paymentIntentId))
      return
    }

    if (kind === 'workshop') {
      const workshopId = meta.workshop_id
      const workshopTierId = meta.workshop_tier_id
      const clientId = meta.client_id
      if (!workshopId || !workshopTierId || !clientId) return
      const tenantId = await tenantForClient(clientId)

      const amountSgd = meta.amount_sgd ?? capturedSgd ?? '0.00'
      const appliedPromotionId = meta.applied_promotion_id || null

      // Idempotency — skip if we already processed this payment intent
      const existing = await existingPayment(tenantId, paymentIntentId)
      if (existing?.status === 'succeeded') return

      const purchase = await purchaseForPayment(tenantId, meta, paymentIntentId, {
        clientId,
        amountSgd,
      }, at, retry)

      if (!existing) {
        await db
          .insert(stripePayments)
          .values({
            tenantId,
            paymentIntentId,
            purchaseId: purchase.id,
            amountSgd: capturedSgd ?? amountSgd,
            kind: 'workshop',
            clientId,
            ...takenBy(source, at),
            status: 'pending',
          })
          .onConflictDoNothing()
      }

      const promoCodeId = meta.promo_code_id || null

      // A workshop place is not held until the Balance reaches zero — the
      // booking is the grant, and it is not made while anything is outstanding.
      // The member is told so at checkout and again on their account page.
      //
      // So the last place can go while a member pays, in seconds or over the
      // weeks a Part Payment takes: `bookWorkshopPaid` counts the places again
      // and refuses a full workshop, and everything paid on the sale goes back.
      const hold = promoCodeId ? { promoCodeId, clientId } : null
      let booked: (Awaited<ReturnType<typeof bookWorkshopPaid>> & { charge: Stripe.Charge | null }) | null
      try {
        booked = await db.transaction(async () => {
          const settled = await settleAndMayGrant(tenantId, purchase, paymentIntentId, source, at, retry, hold)
          if (!settled) return null
          // The booking holds the workshop's days until this delivery commits, and
          // others wait for them: nothing after it may ask the provider anything.
          const place = await bookWorkshopPaid(tenantId, {
            clientId,
            workshopId,
            workshopTierId,
            paymentIntentId,
            purchaseId: purchase.id,
            amountSgd,
            // The List Price checkout showed, off the Purchase's own copy and
            // never the provider session's: an Admin's edit to the tier since
            // cannot change what the place records.
            frozenListPriceSgd: soldListPriceFromMetadata(purchase.metadata as Record<string, string>),
            appliedPromotionId,
            appliedPromoCodeId: promoCodeId,
          })
          return { ...place, charge: settled.charge }
        })
      } catch (err) {
        reportCorruptTerms(err, { purchaseId: purchase.id, workshopTierId })
        if (takenByStudio(source.provider)) throw err
        const gone = ['workshop_tier_not_found', 'workshop_full', 'workshop_not_active', 'already_booked']
        if (!(err instanceof AppError && gone.includes(err.code))) throw err
        await returnRefusedSale(tenantId, purchase, paymentIntentId, source, retry)
        return
      }
      if (!booked) return

      // The clash check ran at checkout start. A class booked while the member
      // was paying is not refused here — the money is taken, and there is no
      // automated refund — so it is reported for the studio to sort out.
      if (booked.created) {
        // The booking is the sale's date in Finance, so it is the day it was paid.
        await db
          .update(bookings)
          .set({ bookedAt: at })
          .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, booked.bookingId)))
        // Staff selling a place were shown the clash before they went on (`workshops/staff-sale.ts`).
        const clash =
          source.provider === 'manual' ? null : await tierDaysClash(tenantId, clientId, workshopId, workshopTierId)
        if (clash) {
          reportError(new Error('workshop place granted over a time clash'), 'workshop time clash after payment', {
            tenantId,
            clientId,
            bookingId: booked.bookingId,
            clashBookingId: clash.bookingId,
          })
        }
      }

      // The provider's receipt link and how it was paid, off the charge,
      // before the Receipt is issued: the Receipt prints how it was paid.
      const learned = { ...receiptOf(booked.charge), ...methodPatch(booked.charge) }
      if (Object.keys(learned).length > 0) {
        await db
          .update(stripePayments)
          .set(learned)
          .where(
            and(
              eq(stripePayments.tenantId, tenantId),
              eq(stripePayments.paymentIntentId, paymentIntentId),
            ),
          )
      }

      // The sale's Receipt. The booking banked the payment and the
      // write above recorded how it was paid, so the Receipt prints both.
      const { issued } = await issueReceipt(db, tenantId, purchase.id)

      // One confirmation, carrying the Receipt, from the delivery that
      // issued it, once that delivery has committed (`afterCommit`).
      if (issued) afterCommit(() => sendWorkshopPurchaseEmail(tenantId, booked.bookingId))
      return
    }
  }

  if ('refunded' in delivery) {
    const charge = delivery.refunded
    const paymentIntentId = typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : null
    if (!paymentIntentId) return

    if (
      charge.metadata?.tenant_id === expectedTenantId &&
      !(await tenantForPaymentIntent(paymentIntentId, expectedTenantId))
    ) {
      throw new RefundAheadOfPayment(paymentIntentId)
    }

    // The whole unwind lives on this event, so a refund issued from the portal
    // and one issued from the provider's dashboard are the same operation. It is
    // idempotent — the provider retries.
    //
    // The charge's own `tenant_id` is passed as a tiebreaker, not as the
    // routing key. One intent can belong to two studios — an archive restored
    // beside its source keeps the intent id in both (migration 0040) — and the
    // resolver cannot pick between them. Stripe copies the intent's metadata
    // onto the charge, and this backend wrote that metadata with its own secret
    // key at checkout, so it is the one statement that says which of the two
    // the money was actually taken for. It is only ever consulted to choose
    // among the tenants the database already named.
    //
    // A delivery that arrived on a studio's OWN endpoint carries a stronger
    // statement than the metadata does: the studio proved itself with its own
    // signing secret, which no metadata can. So it is preferred as the
    // tiebreaker — and, like the metadata, it can only ever choose among the
    // tenants the database already named, so it cannot route money into a
    // studio that holds no row for the intent.
    const claimed = expectedTenantId ?? charge.metadata?.tenant_id ?? null

    // A **Part Refund**, which only the provider's dashboard can make (§14): a
    // pure money event. It is recorded for Finance and touches no entitlement —
    // the member's plan keeps running and their bookings stand.
    if (!isRefundedInFull(charge)) {
      return recordPartRefund(paymentIntentId, claimed, charge.amount_refunded ?? 0, delivery.at)
    }
    await unwindRefund(paymentIntentId, claimed, delivery.at, charge.amount_refunded ?? undefined)
  }
}
