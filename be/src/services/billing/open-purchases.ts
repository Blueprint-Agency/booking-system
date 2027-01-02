/**
 * Unfinished Purchases: reading them, and paying more towards one.
 *
 * **An open Purchase does not expire.** A checkout session does — Stripe's
 * expire after a day, and a capped Promo Code's Hold expires sooner — but the
 * debt does not, because the money the member has already handed over does not
 * evaporate with a browser tab. So this module is what a member comes back to:
 * the list on their account page, and a fresh session minted for whatever is
 * still owed at the moment they ask.
 *
 * Three rules hold the whole thing up, and all three live here rather than at
 * the route:
 *
 *   1. **The Balance is read from the database, every time.** The browser sends
 *      an amount and nothing else; what is outstanding is ours to know.
 *   2. **One live session per Purchase.** A new one expires its predecessor
 *      before it exists, so two open sessions can never together capture more
 *      than the price.
 *   3. **Nothing is granted here.** This takes money. The webhook decides what
 *      that money has bought, by the one question in `balance.ts`.
 */
import { and, count, desc, eq, gt, inArray, isNotNull, sql, type SQL } from 'drizzle-orm'

import { db } from '../../db'
import { clients } from '../../db/schema/identity'
import { purchases, stripePayments } from '../../db/schema/ledger'
import { paynowPayments } from '../../db/schema/paynow'
import { workshops } from '../../db/schema/schedule'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { toCents, toSgd } from '../../shared/money'
import { reportError } from '../../shared/logger'
import { now as clockNow } from '../../lib/clock'
import { requireProviderAccount, stripeForTenant } from '../../lib/stripe'
import { tenantBusinessName } from '../tenants/mail-identity'
import { requireTenantUrl } from '../tenants/urls'
import { partPaymentEnabled } from '../policy/update'
import { amountPaidCents, outstandingCents, type RefundProgress } from './balance'
import {
  chargeableCents,
  mustPayInFull,
  refusePartPaymentWhenDisabled,
  PART_PAYMENT_FLOOR_CENTS,
} from './part-payment'
import { attachCheckoutSession, paymentsForPurchase, type PurchaseRow } from './purchases'
import { heldPaymentsFor, lessParts, type HeldPayments } from './refunds'
import { requestCheckoutSession, type CheckoutLine } from './checkout-session'
import { createSessionSurvivingStaleCustomer, providerCustomerFor } from './payment-customers'
import { daysSilent, isSilent, silenceNotice, silentCutoff } from './refund-notice'
import { tenantTimezone } from '../tenants/tenants'

/** An unfinished Purchase, as every screen that shows one needs to see it. */
export interface OpenPurchaseView {
  id: string
  kind: PurchaseRow['kind']
  /** What was bought, frozen at checkout — see `itemName`. */
  itemName: string
  totalSgd: string
  paidSgd: string
  /** What a Refund of it returns: what was paid, less its Part Refunds. */
  refundSgd: string
  outstandingSgd: string
  /** The Balance can only be settled in one go from here down. */
  mustPayInFull: boolean
  /** When the first payment landed that did not clear it. Null before any did. */
  partPaidAt: Date | null
  createdAt: Date
  /**
   * How many payments the studio is holding against it — and so how many
   * returns a refund of it will put on the statement. Zero for a Purchase
   * opened and never paid towards, which is why it is not a count of rows.
   */
  paymentCount: number
  /** Whether a Refund of it is already on its way — see `RefundProgress`. */
  refundProgress: RefundProgress
}

const NOTHING_HELD: HeldPayments = { count: 0, progress: 'none', byHand: false, partReturnedSgd: '0.00' }

/**
 * The Balance, recomputed from the payment rows rather than read off the
 * Purchase's cached column.
 *
 * They agree — `recomputeBalance` writes one from the other — but the cached
 * column is written by the webhook and this is the read that decides what a
 * member is allowed to be charged. Between a payment landing at the provider
 * and its webhook arriving, the ledger is the earlier and truer word, and the
 * direction of that gap matters: reading the ledger can only ever refuse to
 * charge money we already have.
 */
async function outstandingFor(tenantId: string, purchase: PurchaseRow): Promise<number> {
  const rows = await db
    .select({
      paymentIntentId: stripePayments.paymentIntentId,
      amountSgd: stripePayments.amountSgd,
      status: stripePayments.status,
    })
    .from(stripePayments)
    .where(
      and(eq(stripePayments.tenantId, tenantId), eq(stripePayments.purchaseId, purchase.id)),
    )
  return outstandingCents(toCents(purchase.totalSgd), amountPaidCents(rows))
}

const sgd = (cents: number) => (cents / 100).toFixed(2)

function view(purchase: PurchaseRow, outstanding: number, held: HeldPayments): OpenPurchaseView {
  const metadata = purchase.metadata as Record<string, string>
  const paidSgd = sgd(toCents(purchase.totalSgd) - outstanding)
  return {
    paymentCount: held.count,
    refundProgress: held.progress,
    id: purchase.id,
    kind: purchase.kind,
    itemName: metadata.item_name || 'Purchase',
    totalSgd: purchase.totalSgd,
    paidSgd,
    refundSgd: lessParts(paidSgd, held),
    outstandingSgd: sgd(outstanding),
    mustPayInFull: mustPayInFull(outstanding),
    partPaidAt: purchase.partPaidAt,
    createdAt: purchase.createdAt,
  }
}

/**
 * A member's unfinished Purchases, newest first.
 *
 * Only the ones money has actually been put against. A Purchase is opened the
 * instant a member clicks Pay and stays `open` if they close the tab at the
 * Stripe page, so listing every one of them would fill the account page with
 * abandoned clicks the member owes nothing on and does not remember making.
 * `part_paid_at` is exactly the fold between the two.
 */
export async function listOpenPurchases(
  tenantId: string,
  clientId: string,
): Promise<OpenPurchaseView[]> {
  const rows = await db
    .select()
    .from(purchases)
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.clientId, clientId),
        eq(purchases.status, 'open'),
        sql`${purchases.partPaidAt} is not null`,
      ),
    )
    .orderBy(desc(purchases.createdAt))

  if (rows.length === 0) return []

  // One grouped read for the page, not one per row: the account page and the
  // portal's client detail both call this inside a request that already holds a
  // pooled connection for its whole life.
  const ids = rows.map(r => r.id)
  const [paid, held] = await Promise.all([
    paidByPurchase(tenantId, ids),
    heldPaymentsFor(tenantId, ids),
  ])

  const out: OpenPurchaseView[] = []
  for (const row of rows) {
    const outstanding = outstandingCents(toCents(row.totalSgd), paid.get(row.id) ?? 0)
    // Settled at the provider but not yet at the webhook. It owes nothing, so
    // showing it would offer the member a payment there is no room for.
    if (outstanding > 0) out.push(view(row, outstanding, held.get(row.id) ?? NOTHING_HELD))
  }
  return out
}

/**
 * What has been paid towards each of these Purchases, in one query.
 *
 * The same arithmetic `amountPaidCents` does — `succeeded` only, one row per
 * intent — pushed into Postgres because the alternative is a round trip per
 * purchase. It counts no crediting intent, because nothing is being processed
 * here: this is a read for a screen, not a settlement.
 *
 * A Purchase with no payment rows is absent from the result rather than zero,
 * which the caller reads as zero — the same thing, and it keeps the query to
 * the rows that exist.
 */
async function paidByPurchase(
  tenantId: string,
  purchaseIds: string[],
): Promise<Map<string, number>> {
  const rows = await db
    .select({
      purchaseId: stripePayments.purchaseId,
      // `numeric` sums exactly in Postgres; the cast to cents happens once, on
      // the way out, so nothing here goes through a float.
      paidSgd: sql<string>`coalesce(sum(${stripePayments.amountSgd}), 0)`,
    })
    .from(stripePayments)
    .where(
      and(
        eq(stripePayments.tenantId, tenantId),
        inArray(stripePayments.purchaseId, purchaseIds),
        eq(stripePayments.status, 'succeeded'),
      ),
    )
    .groupBy(stripePayments.purchaseId)
  return new Map(rows.map(r => [r.purchaseId, toCents(r.paidSgd)]))
}

/**
 * One Purchase of this member's, if it is still open and still owes something.
 *
 * Null covers every way there is nothing to say: no such Purchase, somebody
 * else's, settled, refunded, or settled at the provider and not yet at the
 * webhook. The confirmation page reads that null as "this one is done" — which
 * is why the client id is checked here rather than trusted from the caller.
 */
export async function openPurchaseById(
  tenantId: string,
  clientId: string,
  purchaseId: string,
): Promise<OpenPurchaseView | null> {
  const [row] = await db
    .select()
    .from(purchases)
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.clientId, clientId),
        eq(purchases.id, purchaseId),
        eq(purchases.status, 'open'),
      ),
    )
    .limit(1)
  if (!row) return null
  const outstanding = await outstandingFor(tenantId, row)
  if (outstanding <= 0) return null
  const held = await heldPaymentsFor(tenantId, [row.id])
  return view(row, outstanding, held.get(row.id) ?? NOTHING_HELD)
}

/**
 * Read the Purchase and hold its row for the rest of the request.
 *
 * This is what actually makes "one live checkout session per Purchase" true.
 * Expiring the predecessor before creating the successor is only a rule while
 * the two steps cannot interleave, and two taps on Resume are two requests:
 * both would read the same session id, both would expire it, and both would
 * create one — leaving two live sessions that could together capture more than
 * the price.
 *
 * Every request already runs inside one transaction (`withTenant`, and see
 * middleware/tenant.ts), so the lock is held from here through the provider
 * call and the write that records the new session, and released when the
 * request ends. The second tap waits, then reads a Balance that already counts
 * the first — which is the answer it should have had.
 */
async function lockPurchase(tenantId: string, purchaseId: string): Promise<PurchaseRow | null> {
  const [row] = await db
    .select()
    .from(purchases)
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, purchaseId)))
    .limit(1)
    .for('update')
  return row ?? null
}

/**
 * Kill the session now in flight against this Purchase, if there is one.
 *
 * This is the whole of "only one live checkout session per Purchase". Two open
 * sessions against one Balance can together capture more than the price, and
 * afterwards there is no honest way to say which one the member meant — so the
 * predecessor dies before the successor is created, never after.
 *
 * Exactly one refusal is safe to carry on from: the provider saying this
 * session *cannot* be expired, which means it is already completed or already
 * expired — and then only once it is known which. An expired one can take no
 * payment, and a completed one whose payment this Purchase already holds is
 * counted in the Balance read next, so proceeding leaves one live session,
 * which is the invariant. A completed one whose payment has not reached the
 * studio is not counted yet, and a successor for that Balance would charge the
 * member the same money a second time, so it waits for the payment. Every
 * other failure — a timeout, a rate limit, a network drop — leaves the
 * predecessor **alive and unknown**, and creating a successor beside it is how
 * one Purchase captures more than its price. Those abort, and the member is
 * told to try again.
 */
async function expirePredecessor(
  tenantId: string,
  purchase: PurchaseRow,
  payments: readonly { paymentIntentId: string }[],
): Promise<void> {
  const sessionId = purchase.checkoutSessionId
  if (!sessionId) return
  const busy = (
    err: unknown,
    message = 'Your previous payment page is still open. Close it, wait a moment, and try again.',
  ): never => {
    reportError(err, 'could not expire the previous checkout session', {
      scope: 'part-payment',
      purchaseId: purchase.id,
      checkoutSessionId: sessionId,
    })
    throw new ConflictError('checkout_session_busy', { message })
  }
  const stripe = await stripeForTenant(tenantId)
  try {
    await stripe.checkout.sessions.expire(sessionId)
    return
  } catch (err) {
    if (!isAlreadyFinished(err)) return busy(err)
  }
  // No longer open — which way it closed is the whole question. Expired: no
  // payment can arrive on it. Paid on a payment this Purchase already holds:
  // the Balance read next counts it. Paid on one not yet recorded: the money is
  // on its way and the Balance read next does not count it, so a page for that
  // Balance would charge the member the same money twice; refused until the
  // payment lands, as a Refund is (`endOpenCheckout`).
  let session: Awaited<ReturnType<typeof stripe.checkout.sessions.retrieve>>
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId)
  } catch (err) {
    // Unknown on this account: a page made before the studio moved, which
    // nothing can pay on here any more.
    if (isAlreadyFinished(err)) return
    return busy(err)
  }
  if (session.status !== 'complete' || session.payment_status === 'unpaid') return
  const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id
  if (intent && !payments.some(p => p.paymentIntentId === intent)) {
    busy(
      new Error(`checkout session ${sessionId} was paid on ${intent}, not yet recorded`),
      'Your last payment towards this purchase is still reaching the studio. Wait a minute, then refresh to see what is left to pay.',
    )
  }
}

/**
 * Did the provider refuse because there is nothing left to expire?
 *
 * `invalid_request_error` is Stripe's answer for a session that is already
 * complete or already expired — a statement about the session, made after the
 * call was received and understood. Everything else (`api_error`,
 * `rate_limit_error`, a connection failure with no type at all) is a statement
 * about the call, and says nothing about whether the session is still live.
 */
const isAlreadyFinished = (err: unknown): boolean =>
  typeof err === 'object' &&
  err !== null &&
  (err as { type?: unknown }).type === 'StripeInvalidRequestError'

/**
 * Why a Purchase cannot be resumed, in the member's words.
 *
 * A map rather than a chain of ternaries so that adding a status to the enum
 * without deciding what it says here does not compile — every way a Purchase can
 * be closed is a different sentence, and a member reading the wrong one goes to
 * the front desk. **Abandoned** is the one where the studio has given the
 * money back, and offering a Resume button beside that would invite a member to
 * start paying again for something already settled.
 */
const RESUME_REFUSALS: Record<Exclude<PurchaseRow['status'], 'open'>, string> = {
  paid: 'This purchase has already been paid in full.',
  refunded: 'This purchase was refunded.',
  abandoned:
    'This purchase was cancelled and everything you paid towards it has been refunded. Please start again if you still want it.',
}

/** Has the workshop this Purchase is for been cancelled? */
async function workshopCancelled(tenantId: string, purchase: PurchaseRow): Promise<boolean> {
  const workshopId = (purchase.metadata as Record<string, string>).workshop_id
  if (!workshopId) return false
  const [workshop] = await db
    .select({ lifecycle: workshops.lifecycle })
    .from(workshops)
    .where(and(eq(workshops.tenantId, tenantId), eq(workshops.id, workshopId)))
    .limit(1)
  return workshop?.lifecycle === 'cancelled'
}

/**
 * Mint a session for what is still owed on a Purchase the member already
 * started paying.
 *
 * `requestedCents` is null to pay the whole remainder — which is what the
 * account page's Resume button sends unless the member says otherwise, and what
 * a studio with Part Payment switched off can only ever send.
 *
 * **The switch does not gate this.** Turning Part Payment off hides the
 * checkbox on new checkouts; it does not seal a Balance a member is already
 * holding, because the alternative is money the studio has taken against a debt
 * nobody is allowed to clear. What the switch does gate is asking for *part* of
 * the remainder: with it off, the only offer is the whole thing.
 */
export async function resumePurchaseCheckout(args: {
  tenantId: string
  clientId: string
  email: string
  purchaseId: string
  requestedCents: number | null
  /**
   * Did the member ask for this card to be kept?
   *
   * The second instalment is exactly where a saved card earns its keep — the
   * member is here *because* they paid once already — so this path carries the
   * Customer and the consent just as the first one does.
   */
  saveCard?: boolean
}): Promise<{ url: string | null; chargedSgd: string; outstandingSgd: string }> {
  const purchase = await lockPurchase(args.tenantId, args.purchaseId)
  if (!purchase) throw new NotFoundError('purchase_not_found')
  // Scoped by Tenant already; this is the second half — one member may not pay
  // towards, or read the price of, another member's Purchase.
  if (purchase.clientId !== args.clientId) throw new ForbiddenError('not_your_purchase')
  if (purchase.status !== 'open') {
    throw new BadRequestError('purchase_not_open', {
      message: RESUME_REFUSALS[purchase.status],
    })
  }

  // A Refund of it has begun (RFD-20). The Purchase stays `open` until the
  // provider confirms every return, and a payment made in that gap would land
  // on a sale the studio is closing. Asked for at all, not merely recently: an
  // ask the provider later failed is the admin's to issue again, not an
  // invitation to start paying again.
  //
  // The ask is what says so, and only an Admin's refund of the Purchase makes
  // one while it is open (`issueOpenPurchaseRefund`). A card the studio gave
  // back from the provider's dashboard is not a Refund of the Purchase while
  // another payment is still held (`unwindPurchase` leaves it open): it counts
  // for nothing towards the Balance, and the member may still pay what is owed
  // (PAY-62).
  const payments = await paymentsForPurchase(args.tenantId, purchase.id)
  if (payments.some(p => p.refundRequestedAt != null)) {
    throw new BadRequestError('purchase_not_open', {
      message: 'This purchase is being refunded. Everything you paid towards it is on its way back to you.',
    })
  }

  // The rest of a place in a cancelled workshop would be taken only to be given
  // straight back (`bookWorkshopPaid`).
  if (purchase.kind === 'workshop' && (await workshopCancelled(args.tenantId, purchase))) {
    throw new BadRequestError('workshop_not_active', {
      message: 'This workshop has been cancelled, so there is nothing more to pay. Please ask the studio to refund what you have paid.',
    })
  }

  const outstanding = await outstandingFor(args.tenantId, purchase)
  // Only a Purchase money has been paid into is resumed (PAY-61) — the ones the
  // account page lists. One opened at checkout and never paid towards still
  // carries its checkout's price, a Promo Code's cut included, but not the Hold
  // that let it: that lapsed with its page, and a fresh session here would
  // charge the discount without claiming a place, or charge it twice beside a
  // second checkout that took the Hold over. Such a sale is started again.
  if (outstanding >= toCents(purchase.totalSgd)) {
    throw new BadRequestError('purchase_not_open', {
      message: 'Nothing has been paid towards this purchase yet. Start again from the item you want.',
    })
  }
  // Asking for part of the remainder needs the studio's switch on; asking to
  // clear it does not, and never will — see the note above.
  if (args.requestedCents != null && !(await partPaymentEnabled(args.tenantId))) {
    refusePartPaymentWhenDisabled(args.requestedCents)
  }
  const charge = chargeableCents(outstanding, args.requestedCents)
  // Before the predecessor is touched: a studio that has stopped taking online
  // payments is told so, not handed `checkout_session_busy` because the
  // expiry it could not make read like a session still in flight.
  await requireProviderAccount(args.tenantId)

  await expirePredecessor(args.tenantId, purchase, payments)

  const metadata = purchase.metadata as Record<string, string>
  const clientUrl = await requireTenantUrl('client', args.tenantId)
  const studioName = await tenantBusinessName(args.tenantId)
  // The lines describe what is STILL owed, so the difference between them and
  // the charge is what will be owed after this card — which is the sentence
  // `partPaymentLine` puts under it.
  const lines: CheckoutLine[] = [
    {
      name: metadata.item_name || 'Purchase',
      description: `Balance outstanding · ${studioName}`,
      amountCents: outstanding,
    },
  ]

  const [stripe, customerId] = await Promise.all([
    stripeForTenant(args.tenantId),
    providerCustomerFor({
      tenantId: args.tenantId,
      clientId: args.clientId,
      email: args.email,
    }),
  ])
  // A Customer the provider has forgotten is dropped and the session built
  // again without one, rather than leaving this member unable to finish paying
  // a Balance the studio is already holding money against.
  const session = await createSessionSurvivingStaleCustomer(
    { tenantId: args.tenantId, clientId: args.clientId, customerId },
    customer =>
      requestCheckoutSession(stripe, {
        tenantId: args.tenantId,
        email: args.email,
        lines,
        // An open Purchase does not expire. A Hold that once capped this
        // sale was Consumed by the first payment and the price locked with
        // it, so there is nothing left for an expiry to protect.
        expiresAt: null,
        metadata: { ...metadata, purchase_id: purchase.id },
        successUrl: `${clientUrl}/booking/confirmation?type=balance&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${clientUrl}/account?resumed=${purchase.id}`,
        // Always a part-payment session, even when it settles the Balance:
        // it is the second card on a split purchase either way, and
        // cards-only is what makes it land while the member watches.
        partPaymentCents: charge,
        // The Customer, so the hosted page lists the cards this member
        // already kept and the second instalment is a click rather than a
        // card number. `saveCard` is their answer to our own box.
        customerId: customer,
        saveCard: args.saveCard,
      }),
  )
  await attachCheckoutSession(args.tenantId, purchase.id, session.id)

  return {
    url: session.url,
    chargedSgd: sgd(charge),
    outstandingSgd: sgd(outstanding - charge),
  }
}

/**
 * What the studio is holding against Purchases that have granted nothing.
 *
 * A **stock, not a flow**: money currently held, read at this instant, and so
 * not scoped to the finance period beside it — the same shape as Active
 * Members, and for the same reason. A part payment made in June and settled in
 * July was held in June and is held no longer, and there is no column that can
 * say what the figure was on 30 June.
 *
 * It is deliberately not revenue and is never added to Gross or Net. It is here
 * so that money the studio is holding is somewhere an owner can see it, rather
 * than simply missing from their picture of their own cash.
 *
 * Less what went back in Part Refunds, which the Balance does not take off: a
 * member is not asked again for it, but the studio no longer holds it.
 */
export async function heldOnOpenPurchases(tenantId: string): Promise<number> {
  const returned = sql`coalesce((
    select sum((part->>'amount_sgd')::numeric)
    from stripe_payments held, jsonb_array_elements(held.part_refunds) part
    where held.tenant_id = ${tenantId} and held.purchase_id = ${purchases.id} and held.status = 'succeeded'
  ), 0)`
  const [row] = await db
    .select({ total: sql<string | null>`coalesce(sum(greatest(${purchases.amountPaidSgd} - ${returned}, 0)), 0)` })
    .from(purchases)
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.status, 'open')))
  return toCents(row?.total ?? '0') / 100
}

const PAYMENT_PAGE_LIFETIME_MS = 24 * 60 * 60 * 1000

/**
 * Open workshop Purchases for this tier that a member can still pay into:
 * unpaid ones whose payment page may still be live, part-paid ones, and ones
 * the member says they paid by PayNow, which wait on staff however long that is.
 * A PayNow Payment that was cancelled or not received has no page left to pay on.
 */
export async function payableSalesOfWorkshopTier(
  tenantId: string,
  workshopTierId: string,
): Promise<{ unpaid: number; partPaid: number; paynow: number }> {
  const pageOpenSince = new Date(clockNow().getTime() - PAYMENT_PAGE_LIFETIME_MS).toISOString()
  const paynow = sql`${paynowPayments.status} is not distinct from 'submitted'`
  const payable = sql`(${paynowPayments.status} is null or ${paynowPayments.status} = 'awaiting')`
  const [row] = await db
    .select({
      unpaid: sql<number>`count(*) filter (where ${payable} and ${purchases.partPaidAt} is null and ${purchases.createdAt} > ${pageOpenSince}::timestamptz)`,
      partPaid: sql<number>`count(*) filter (where ${purchases.partPaidAt} is not null)`,
      paynow: sql<number>`count(*) filter (where ${paynow})`,
    })
    .from(purchases)
    .leftJoin(paynowPayments, eq(paynowPayments.purchaseId, purchases.id))
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.kind, 'workshop'),
        eq(purchases.status, 'open'),
        sql`lower(${purchases.metadata}->>'workshop_tier_id') = lower(${workshopTierId})`,
      ),
    )
  return { unpaid: Number(row?.unpaid ?? 0), partPaid: Number(row?.partPaid ?? 0), paynow: Number(row?.paynow ?? 0) }
}

/**
 * A part-paid Purchase that has gone quiet, as the portal's list shows one.
 *
 * The member is named because this list is read across the whole studio rather
 * than from inside one member's page — an admin settling these is working
 * through money, not through people.
 */
export interface SilentPurchaseView extends OpenPurchaseView {
  clientId: string
  clientName: string
  clientEmail: string
  /** The last payment that landed. What the silence is measured from. */
  lastPaymentAt: Date
  daysSilent: number
  silenceNotice: string
}

/**
 * Part-paid Purchases nobody has touched for a long time.
 *
 * **Nothing is swept.** This is a list and only a list: money moving back to a
 * member without a person choosing it is not an improvement on money sitting
 * still, so the studio is told these exist and an admin decides each one. That
 * is also why there is no job, no `notified_at` column and no state — the query
 * is the feature, and it answers the same whether it is run once or never.
 *
 * Silence is measured from the **last** payment rather than from `part_paid_at`,
 * because a member who put a second card down last week is mid-purchase. See
 * `isSilent` for the threshold and why the number is a judgement.
 */
// The held set — `succeeded` and `pending` — because that is what a refund will
// call the provider about, so the count the admin reads is the number of lines
// the statement will grow by.
const heldPaymentJoin = and(
  eq(stripePayments.purchaseId, purchases.id),
  inArray(stripePayments.status, ['succeeded', 'pending']),
)

/** Part-paid and still open: the Purchases that can go silent. `extra` narrows further (e.g. not dismissed). */
const partPaidOpen = (tenantId: string, extra?: SQL) =>
  and(eq(purchases.tenantId, tenantId), eq(purchases.status, 'open'), sql`${purchases.partPaidAt} is not null`, extra)

/** Silent: the last held payment is no later than `silentCutoff(now)`, the threshold `isSilent` reads. */
const lastPaymentIsSilent = (now: Date) => sql`max(${stripePayments.createdAt}) <= ${silentCutoff(now).toISOString()}`

/**
 * How many part-paid Purchases are silent at `now`, in SQL, through the same
 * predicate `listSilentPartPaidPurchases` lists by (`partPaidOpen`, the held-payment
 * join and `lastPaymentIsSilent`). `extra` narrows it, as for the list.
 */
export async function countSilentPartPaidPurchases(tenantId: string, now: Date, extra?: SQL): Promise<number> {
  const silent = db
    .select({ id: purchases.id })
    .from(purchases)
    .innerJoin(clients, eq(clients.id, purchases.clientId))
    .innerJoin(stripePayments, heldPaymentJoin)
    .where(partPaidOpen(tenantId, extra))
    .groupBy(purchases.id)
    .having(lastPaymentIsSilent(now))
    .as('silent_purchases')
  const [row] = await db.select({ n: count() }).from(silent)
  return Number(row?.n ?? 0)
}

/**
 * Open Purchases with who bought each and when the last held payment landed.
 * The joins are outer: a permanently deleted member leaves the sale and the
 * money behind, and a list of money may not lose either.
 */
const openPurchaseRows = (where: SQL | undefined) =>
  db
    .select({
      purchase: purchases,
      clientName: clients.name,
      clientEmail: clients.email,
      clientPhone: clients.phone,
      lastPaymentAt: sql<string | null>`max(${stripePayments.createdAt})`,
      paymentCount: sql<number>`count(${stripePayments.id})::int`,
    })
    .from(purchases)
    .leftJoin(clients, eq(clients.id, purchases.clientId))
    .leftJoin(stripePayments, heldPaymentJoin)
    .where(where)
    .groupBy(purchases.id, purchases.tenantId, clients.name, clients.email, clients.phone)
    .$dynamic()

type OpenPurchaseRow = Awaited<ReturnType<typeof openPurchaseRows>>[number]

/**
 * Each row as its screens read it. `heldPaymentsFor` says whether a Refund of it
 * is already on its way: the same read the member page makes, so both withhold
 * the button on the same terms.
 */
async function viewsOf(tenantId: string, rows: readonly OpenPurchaseRow[]): Promise<OpenPurchaseView[]> {
  const held = await heldPaymentsFor(tenantId, rows.map(r => r.purchase.id))
  return rows.map(({ purchase, paymentCount }) =>
    view(
      purchase,
      outstandingCents(toCents(purchase.totalSgd), toCents(purchase.amountPaidSgd)),
      held.get(purchase.id) ?? { ...NOTHING_HELD, count: Number(paymentCount ?? 0) },
    ),
  )
}

export async function listSilentPartPaidPurchases(
  tenantId: string,
  now: Date = new Date(),
  extra?: SQL,
): Promise<SilentPurchaseView[]> {
  // A Purchase whose member was permanently deleted keeps the sale and loses
  // the person: there is nobody left to chase, so it is never silent.
  const rows = await openPurchaseRows(and(partPaidOpen(tenantId, extra), isNotNull(purchases.clientId)))
    .having(lastPaymentIsSilent(now))
    .orderBy(purchases.createdAt)

  const views = await viewsOf(tenantId, rows)
  const timezone = await tenantTimezone(tenantId)
  return rows.flatMap((row, i) => {
    if (!row.lastPaymentAt || !row.purchase.clientId || row.clientName === null || row.clientEmail === null) return []
    const lastPaymentAt = new Date(row.lastPaymentAt)
    return {
      ...views[i]!,
      clientId: row.purchase.clientId,
      clientName: row.clientName,
      clientEmail: row.clientEmail,
      lastPaymentAt,
      daysSilent: daysSilent(lastPaymentAt, now),
      silenceNotice: silenceNotice(lastPaymentAt, now, timezone),
    }
  })
}

/** An Open Purchase with money on it, silent or not, as Partial payments lists it. */
export interface HeldPurchaseView extends OpenPurchaseView {
  /** Who is buying; all null once that member was permanently deleted. */
  clientId: string | null
  clientName: string | null
  clientPhone: string | null
  lastPaymentAt: Date
  daysSilent: number
  /** On the list `listSilentPartPaidPurchases` makes, which the badge and the bell count. */
  silent: boolean
}

/**
 * Every Open Purchase the studio is holding money against, quietest first, with
 * what it holds on them all and what they still owe.
 *
 * The rows and `heldSgd` are Finance's `part_payments` (`financeAttention`): the
 * same Purchases it counts, and the same sum.
 */
export async function listHeldPurchases(
  tenantId: string,
  now: Date = new Date(),
): Promise<{ purchases: HeldPurchaseView[]; heldSgd: string; outstandingSgd: string }> {
  const rows = await openPurchaseRows(
    and(eq(purchases.tenantId, tenantId), eq(purchases.status, 'open'), gt(purchases.amountPaidSgd, '0')),
  )
  const views = await viewsOf(tenantId, rows)
  const list = rows.map((row, i): HeldPurchaseView => {
    const { purchase } = row
    const lastPaymentAt = row.lastPaymentAt ? new Date(row.lastPaymentAt) : (purchase.partPaidAt ?? purchase.createdAt)
    return {
      ...views[i]!,
      clientId: purchase.clientId,
      clientName: row.clientName,
      clientPhone: row.clientPhone,
      lastPaymentAt,
      daysSilent: daysSilent(lastPaymentAt, now),
      silent:
        purchase.clientId !== null &&
        purchase.partPaidAt !== null &&
        row.lastPaymentAt !== null &&
        isSilent(lastPaymentAt, now),
    }
  })
  list.sort((a, b) => a.lastPaymentAt.getTime() - b.lastPaymentAt.getTime() || a.id.localeCompare(b.id))
  return {
    purchases: list,
    heldSgd: toSgd(toCents(await heldOnOpenPurchases(tenantId))),
    outstandingSgd: toSgd(list.reduce((cents, p) => cents + toCents(p.outstandingSgd), 0)),
  }
}

/** Re-exported so a route can quote the floor and the switch from one module. */
export { PART_PAYMENT_FLOOR_CENTS, partPaymentEnabled }
