import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { requireProviderAccount, stripeForTenant } from '../../lib/stripe'
import { outbound, VendorTimeoutError } from '../../lib/outbound'
import { AppError, NotFoundError } from '../../shared/errors'
import { ERROR_CODES } from '../../shared/error-codes'
import { quoteCrossLocationAddOn } from '../../services/packages/purchase'
import {
  beginCrossLocationCheckout,
  beginPackageCheckout,
  billToForPackage,
} from '../../services/packages/checkout'
import { beginCorporateCheckout } from '../../services/corporate/checkout'
import { beginWorkshopCheckout } from '../../services/workshops/checkout'
import {
  beginMerchCheckout,
  listMerchOrders,
  serializeMerchOrder,
} from '../../services/catalog/merch-orders'
import { startPayment } from '../../services/billing/start-payment'
import { paynowOffered } from '../../services/paynow/settings'
import {
  cancelPaynowPayment,
  listMemberPaynowPayments,
  memberPaynowPayment,
  submitPaynowPayment,
  type MemberPaynowPayment,
  type PaynowPaymentView,
} from '../../services/paynow/payments'
import {
  listOpenPurchases,
  partPaymentEnabled,
  resumePurchaseCheckout,
  PART_PAYMENT_FLOOR_CENTS,
  type OpenPurchaseView,
} from '../../services/billing/open-purchases'
import { describeProduct, previewPromoCode } from '../../services/packages/promo-redemption'
import { checkoutOutcome } from '../../services/billing/checkout-outcome'
import { billToFor } from '../../services/billing-details/billing-details'
import { requireTenantUrl } from '../../services/tenants/urls'
import { checkoutRateLimit } from '../../middleware/checkout-rate-limit'
import { tenantId } from '../../middleware/tenant'

/**
 * Part Payment: how much of the price to put on this card.
 *
 * Dollars on the wire because that is what the member typed, cents everywhere
 * behind it. Absent — the default —
 * charges the whole price. The number is **not** trusted: the service checks it
 * against the Balance it reads for itself, refuses anything larger, and ignores
 * it outright where the studio has Part Payment switched off.
 */
const partPaymentSgd = z
  .number({ message: 'Enter an amount to pay now.' })
  .positive('Enter an amount to pay now.')
  .max(999999)
  .optional()

/** Dollars as the member typed them, in cents, or null for the whole price. */
const requestedCents = (sgd: number | undefined): number | null =>
  sgd === undefined ? null : Math.round(sgd * 100)

/**
 * "Save this card for next time" — the member's consent, carried from
 * our own checkout page.
 *
 * The provider's hosted page has no box of its own on the API version this
 * platform pins, so the box is ours and this is what it said. Absent is **no**:
 * a card is only ever kept because somebody asked for it to be, and defaulting
 * a missing field to true would save a card for every member who is running an
 * older build of the app.
 */
const saveCard = z.boolean().optional()

/**
 * The member's Billing details this Purchase is billed to: one of their
 * own sets, copied onto the Purchase and so onto its Receipt as Bill to.
 *
 * Every member purchase names one, free ones included, except a trial
 * (`billToForPackage`). Optional to the parser so that a trial may leave it
 * out, and any other request naming none is refused with its own code,
 * `billing_details_required` (`billToFor`), rather than as a malformed body.
 */
const billingDetailsId = z.string().uuid().optional()

/** How the member chose to pay: by card on Stripe, or by the studio's own PayNow QR. Absent is a card. */
const paymentMethod = z.enum(['card', 'paynow']).optional()

/**
 * Where Stripe sends the member back to.
 *
 * A whole-price sale lands on its own confirmation — the plan it granted, the
 * workshop it booked. A part payment lands on the **balance** page instead: it
 * granted nothing, so "you're all set" would be a lie told at exactly the
 * moment the member is deciding whether they still have to do something. That
 * page reads the outstanding balance back from the server and offers the next
 * card. Note that a part payment intended to settle the whole thing still lands
 * there, and the page then says so — it asks the server rather than assuming.
 */
const balanceAware = (clientUrl: string, partSgd: number | undefined, query: string): string =>
  `${clientUrl}/booking/confirmation?${partSgd === undefined ? query : 'type=balance'}&session_id={CHECKOUT_SESSION_ID}`

const planCheckoutSchema = z.object({
  package_kind: z.enum(['class', 'pt']),
  package_id: z.string().uuid(),
  promo_code: z.string().optional(),
  part_payment_sgd: partPaymentSgd,
  /** Home Location — required for an Unlimited Plan, refused for anything else (§1). */
  location_id: z.string().uuid().optional(),
  /** The instructor picked for an Instructor-Bound PT package — required for
   *  one, refused for anything else. */
  instructor_id: z.string().uuid().optional(),
  /** Buy the Cross-Location Add-On with the plan — one session, two line items (§5). */
  cross_location_add_on: z.boolean().optional(),
  save_card: saveCard,
  billing_details_id: billingDetailsId,
  payment_method: paymentMethod,
})

/**
 * A corporate package (fe-client-features §6.2): paid whole at its price, and
 * nothing else. Strict, so a Promo Code, a part payment or a plan's extras are
 * refused rather than quietly ignored into a charge the member did not expect.
 */
const corporateCheckoutSchema = z
  .object({
    package_kind: z.literal('corporate'),
    package_id: z.string().uuid(),
    save_card: saveCard,
    billing_details_id: billingDetailsId,
    payment_method: paymentMethod,
  })
  .strict()

const checkoutPackageSchema = z.discriminatedUnion('package_kind', [planCheckoutSchema, corporateCheckoutSchema])

/** The plan the Add-On attaches to. It belongs to one plan, never to a member. */
const crossLocationQuoteSchema = z.object({ client_package_id: z.string().uuid() })

const crossLocationSchema = crossLocationQuoteSchema.extend({
  billing_details_id: billingDetailsId,
  payment_method: paymentMethod,
})

const merchCheckoutSchema = z.object({
  merch_id: z.string().uuid(),
  billing_details_id: billingDetailsId,
  payment_method: paymentMethod,
})

// The product travels with the code (§11) — without it the endpoint cannot
// answer the scope case. Either a package or a workshop tier, never both.
const validatePromoSchema = z.intersection(
  z.object({ code: z.string().min(1) }),
  z.union([
    z.object({
      package_kind: z.enum(['class', 'pt']),
      package_id: z.string().uuid(),
    }),
    z.object({
      workshop_id: z.string().uuid(),
      workshop_tier_id: z.string().uuid(),
    }),
  ]),
)

const checkoutWorkshopSchema = z.object({
  workshop_id: z.string().uuid(),
  workshop_tier_id: z.string().uuid(),
  promo_code: z.string().optional(),
  part_payment_sgd: partPaymentSgd,
  save_card: saveCard,
  billing_details_id: billingDetailsId,
  payment_method: paymentMethod,
})

/** Resuming an unfinished Purchase. No amount pays whatever is still owed. */
const resumeSchema = z.object({ part_payment_sgd: partPaymentSgd, save_card: saveCard })

const purchaseParam = z.object({ id: z.string().uuid() })

/** An open Purchase as the account page reads it. */
const serializeOpenPurchase = (p: OpenPurchaseView) => ({
  id: p.id,
  kind: p.kind,
  item_name: p.itemName,
  total_sgd: p.totalSgd,
  paid_sgd: p.paidSgd,
  outstanding_sgd: p.outstandingSgd,
  must_pay_in_full: p.mustPayInFull,
  part_paid_at: p.partPaidAt,
  created_at: p.createdAt,
})

/** A PayNow Payment as the member reads it. */
const serializePaynowPayment = (p: PaynowPaymentView) => ({
  id: p.id,
  kind: p.kind,
  item_name: p.itemName,
  amount_sgd: p.amountSgd,
  status: p.status,
  submitted_at: p.submittedAt,
  reject_reason: p.rejectReason,
  replaced: p.replaced,
  created_at: p.createdAt,
})

/** The same payment on its own page: with the QR to pay and the message to send. */
const serializePaynowPage = (p: MemberPaynowPayment) => ({
  ...serializePaynowPayment(p),
  qr_url: p.qrUrl,
  whatsapp: p.whatsapp,
})

const app = new Hono()
  // A preview, not a claim: the place is claimed when checkout starts. A refusal
  // is an answer rather than an error, so it comes back 200 with the member's
  // own sentence — the same sentence the checkout refusal carries.
  .post('/checkout/validate-promo', zValidator('json', validatePromoSchema), async c => {
    const clientId = c.get('clientId')
    const body = c.req.valid('json')
    const item = await describeProduct(
      tenantId(c),
      'package_id' in body
        ? { packageKind: body.package_kind, packageId: body.package_id }
        : { workshopId: body.workshop_id, workshopTierId: body.workshop_tier_id },
    )
    try {
      const applied = await previewPromoCode({
        tenantId: tenantId(c),
        codeText: body.code,
        clientId,
        product: item.product,
        productName: item.name,
        basePriceSgd: item.basePriceSgd,
      })
      return c.json({
        valid: true,
        promo_code_id: applied.promoCodeId,
        code: applied.code,
        label: applied.label,
        discount_sgd: applied.discountSgd,
        effective_price_sgd: applied.effectivePriceSgd,
      })
    } catch (err) {
      if (err instanceof AppError && err.code === 'promo_code_invalid') {
        return c.json({ valid: false, ...(err.details ?? {}) }, 200)
      }
      throw err
    }
  })
  .post('/checkout/package', zValidator('json', checkoutPackageSchema), async c => {
    const body = c.req.valid('json')
    // Who the sale is billed to is resolved before anything is opened or
    // claimed: unless it is for a trial, a request naming no set of the
    // member's own goes no further.
    if (body.package_kind === 'corporate') {
      const billTo = await billToFor(tenantId(c), c.get('clientId'), body.billing_details_id)
      const corporate = await beginCorporateCheckout(tenantId(c), c.get('clientId'), body.package_id, billTo)
      if (corporate.outcome === 'granted') {
        return c.json(
          { outcome: 'granted', corporate_request_id: corporate.corporateRequestId, free: true },
          201,
        )
      }
      const clientUrl = await requireTenantUrl('client', tenantId(c))
      const started = await startPayment(body.payment_method, {
        tenantId: tenantId(c),
        email: c.get('clientRow').email,
        lines: corporate.lines,
        purchaseLines: corporate.purchaseLines,
        expiresAt: null,
        metadata: corporate.metadata,
        // Back to the member's corporate bookings, where the new request is
        // and the studio's WhatsApp button with it (fe-client-features §6.2).
        successUrl: `${clientUrl}/account/bookings?type=corporate&submitted=corporate&package_id=${body.package_id}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${clientUrl}/checkout?package=${body.package_id}&kind=corporate&cancelled=1`,
        saveCard: body.save_card,
        billTo,
      })
      return c.json(started)
    }
    const billTo = await billToForPackage({
      tenantId: tenantId(c),
      clientId: c.get('clientId'),
      packageKind: body.package_kind,
      packageId: body.package_id,
      crossLocationAddOn: body.cross_location_add_on,
      billingDetailsId: body.billing_details_id,
    })
    const quote = await beginPackageCheckout({
      tenantId: tenantId(c),
      clientId: c.get('clientId'),
      packageKind: body.package_kind,
      packageId: body.package_id,
      promoCode: body.promo_code,
      locationId: body.location_id,
      instructorId: body.instructor_id,
      crossLocationAddOn: body.cross_location_add_on,
      billTo,
    })
    if (quote.outcome === 'granted') {
      return c.json({ outcome: 'granted', client_package_id: quote.clientPackageId, free: true }, 201)
    }
    // Where Stripe sends the member back to — this studio's app, not a
    // platform-wide origin, which would land a member of another studio on
    // somebody else's confirmation page, signed out.
    const clientUrl = await requireTenantUrl('client', tenantId(c))
    const started = await startPayment(body.payment_method, {
      tenantId: tenantId(c),
      email: c.get('clientRow').email,
      lines: quote.lines,
      purchaseLines: quote.purchaseLines,
      expiresAt: quote.expiresAt,
      metadata: quote.metadata,
      // A part payment lands on the balance page, not the "you're all set" one:
      // it has granted nothing, and a confirmation screen saying otherwise is
      // the single most misleading thing this flow could do.
      successUrl: balanceAware(
        clientUrl,
        body.part_payment_sgd,
        `type=package&package_id=${body.package_id}&package_kind=${body.package_kind}`,
      ),
      cancelUrl: `${clientUrl}/checkout?package=${body.package_id}&kind=${body.package_kind}&cancelled=1`,
      requestedPartPaymentCents: requestedCents(body.part_payment_sgd),
      saveCard: body.save_card,
      billTo,
    })
    return c.json(started)
  })
  // The Add-On bought later against a plan the member already holds (§5). Its
  // own session, told apart by the `kind` metadata, which names the plan the
  // webhook must fill the column on. A quote first, so the member sees the
  // months-times-rate arithmetic before they are asked to pay it.
  .post('/checkout/cross-location/quote', zValidator('json', crossLocationQuoteSchema), async c => {
    const q = await quoteCrossLocationAddOn(
      tenantId(c),
      c.get('clientId'),
      c.req.valid('json').client_package_id,
    )
    return c.json({
      client_package_id: q.clientPackageId,
      months: q.months,
      rate_sgd: q.rateSgd,
      price_sgd: q.priceSgd,
    })
  })
  .post('/checkout/cross-location', zValidator('json', crossLocationSchema), async c => {
    const body = c.req.valid('json')
    const billTo = await billToFor(tenantId(c), c.get('clientId'), body.billing_details_id)
    const quote = await beginCrossLocationCheckout(tenantId(c), c.get('clientId'), body.client_package_id)
    const clientUrl = await requireTenantUrl('client', tenantId(c))
    const started = await startPayment(body.payment_method, {
      tenantId: tenantId(c),
      email: c.get('clientRow').email,
      lines: quote.lines,
      purchaseLines: quote.purchaseLines,
      expiresAt: null,
      metadata: quote.metadata,
      successUrl: `${clientUrl}/booking/confirmation?type=cross_location&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${clientUrl}/account?cancelled=1`,
      billTo,
    })
    return c.json(started)
  })
  // Merch: one item, no Promo Code, no review page. Paid for online and handed
  // over at the studio, which is what the client app's notice says.
  .post('/checkout/merch', zValidator('json', merchCheckoutSchema), async c => {
    const { merch_id, billing_details_id, payment_method } = c.req.valid('json')
    const billTo = await billToFor(tenantId(c), c.get('clientId'), billing_details_id)
    const quote = await beginMerchCheckout({
      tenantId: tenantId(c),
      clientId: c.get('clientId'),
      merchId: merch_id,
      billTo,
    })
    if (quote.outcome === 'granted') {
      return c.json({ outcome: 'granted', order_id: quote.orderId, free: true }, 201)
    }
    const clientUrl = await requireTenantUrl('client', tenantId(c))
    const started = await startPayment(payment_method, {
      tenantId: tenantId(c),
      email: c.get('clientRow').email,
      lines: quote.lines,
      purchaseLines: quote.purchaseLines,
      expiresAt: quote.expiresAt,
      metadata: quote.metadata,
      successUrl: `${clientUrl}/booking/confirmation?type=merch&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${clientUrl}/merch?cancelled=1`,
      billTo,
    })
    return c.json(started)
  })
  // What this studio offers at checkout, before there is anything to buy.
  // Read on the checkout page so the Part Payment checkbox is absent — not
  // disabled — where the studio has not turned it on.
  .get('/checkout/options', async c => {
    return c.json({
      part_payment: {
        enabled: await partPaymentEnabled(tenantId(c)),
        floor_sgd: (PART_PAYMENT_FLOOR_CENTS / 100).toFixed(2),
      },
      paynow: { enabled: await paynowOffered(tenantId(c)) },
    })
  })
  // PayNow Payments: checkouts paid by the studio's own QR. The member's list,
  // one payment's page, "I've paid", which puts it in front of staff and grants
  // nothing, and taking that back.
  .get('/paynow', async c => {
    const rows = await listMemberPaynowPayments(tenantId(c), c.get('clientId'))
    return c.json({ payments: rows.map(serializePaynowPayment) })
  })
  .get('/paynow/:id', zValidator('param', purchaseParam), async c =>
    c.json(serializePaynowPage(await memberPaynowPayment(tenantId(c), c.get('clientId'), c.req.valid('param').id))),
  )
  .post('/paynow/:id/submit', zValidator('param', purchaseParam), async c => {
    const { id } = c.req.valid('param')
    await submitPaynowPayment(tenantId(c), c.get('clientId'), id)
    return c.json(serializePaynowPage(await memberPaynowPayment(tenantId(c), c.get('clientId'), id)))
  })
  .post('/paynow/:id/cancel', zValidator('param', purchaseParam), async c => {
    const { id } = c.req.valid('param')
    await cancelPaynowPayment(tenantId(c), c.get('clientId'), id)
    return c.json(serializePaynowPage(await memberPaynowPayment(tenantId(c), c.get('clientId'), id)))
  })
  // Unfinished purchases — a Balance the member left outstanding. They do not
  // expire, so this is a list the member can come back to whenever they like.
  .get('/purchases/open', async c => {
    const rows = await listOpenPurchases(tenantId(c), c.get('clientId'))
    return c.json({ purchases: rows.map(serializeOpenPurchase) })
  })
  // Pay more towards one. A fresh session for whatever is still owed, minted
  // from the Balance in the database — the body says how much of it to charge
  // and nothing else. The predecessor session dies before this one exists.
  .post(
    '/purchases/:id/resume',
    // Opens a payment page as a checkout does, so it spends the same budget.
    checkoutRateLimit,
    zValidator('param', purchaseParam),
    zValidator('json', resumeSchema),
    async c => {
      const result = await resumePurchaseCheckout({
        tenantId: tenantId(c),
        clientId: c.get('clientId'),
        email: c.get('clientRow').email,
        purchaseId: c.req.valid('param').id,
        requestedCents: requestedCents(c.req.valid('json').part_payment_sgd),
        saveCard: c.req.valid('json').save_card,
      })
      return c.json({
        url: result.url,
        charged_sgd: result.chargedSgd,
        outstanding_after_sgd: result.outstandingSgd,
      })
    },
  )
  // Purchase history: what the member bought and is collecting at the studio.
  .get('/merch-orders', async c => {
    const rows = await listMerchOrders(tenantId(c), c.get('clientId'))
    return c.json({ orders: rows.map(serializeMerchOrder) })
  })
  .post('/checkout/workshop', zValidator('json', checkoutWorkshopSchema), async c => {
    const body = c.req.valid('json')
    const billTo = await billToFor(tenantId(c), c.get('clientId'), body.billing_details_id)
    const quote = await beginWorkshopCheckout(tenantId(c), {
      clientId: c.get('clientId'),
      workshopId: body.workshop_id,
      workshopTierId: body.workshop_tier_id,
      promoCode: body.promo_code,
      billTo,
    })
    if (quote.outcome === 'granted') {
      return c.json({ outcome: 'granted', booking_id: quote.bookingId, free: true }, 201)
    }
    const clientUrl = await requireTenantUrl('client', tenantId(c))
    const started = await startPayment(body.payment_method, {
      tenantId: tenantId(c),
      email: c.get('clientRow').email,
      lines: quote.lines,
      purchaseLines: quote.purchaseLines,
      expiresAt: quote.expiresAt,
      metadata: quote.metadata,
      successUrl: balanceAware(
        clientUrl,
        body.part_payment_sgd,
        `type=workshop&workshop_id=${body.workshop_id}&workshop_tier_id=${body.workshop_tier_id}`,
      ),
      cancelUrl: `${clientUrl}/checkout?workshop=${body.workshop_id}&tier=${body.workshop_tier_id}&cancelled=1`,
      requestedPartPaymentCents: requestedCents(body.part_payment_sgd),
      saveCard: body.save_card,
      billTo,
    })
    return c.json(started)
  })
  // Called by the confirmation page after Stripe redirects back.
  // Idempotent — safe to call multiple times. Handles the case where the webhook
  // hasn't fired yet (no Stripe CLI listener in local dev).
  .post('/checkout/sync-session', zValidator('json', z.object({ session_id: z.string() })), async c => {
    const { session_id } = c.req.valid('json')
    const clientId = c.get('clientId')

    const account = await requireProviderAccount(tenantId(c))
    const stripe = await stripeForTenant(tenantId(c))
    let session: Awaited<ReturnType<typeof stripe.checkout.sessions.retrieve>>
    try {
      session = await outbound('stripe', 'checkout.sessions.retrieve', () =>
        stripe.checkout.sessions.retrieve(session_id),
      )
    } catch (err) {
      if (err instanceof VendorTimeoutError) throw err
      throw new NotFoundError('session_not_found')
    }

    if (session.metadata?.client_id !== clientId) {
      return c.json({ error: ERROR_CODES.forbidden }, 403)
    }

    if (session.payment_status !== 'paid') {
      return c.json({ status: 'pending' })
    }

    const { handleStripeEvent } = await import('../../services/billing/webhook-handler')
    // With the account the session was just read from. It was retrieved
    // with this studio's own key, so that is the account the money is on — and
    // a payment recorded here without it would read as the platform's, which
    // the app can never refund. Whichever of this and the webhook lands first
    // writes the row, so both must stamp the same account.
    await handleStripeEvent(
      {
        type: 'checkout.session.completed',
        data: { object: session },
      } as any,
      tenantId(c),
      account.accountId,
    )

    const outcome = await checkoutOutcome(tenantId(c), clientId, {
      purchaseId: session.metadata?.purchase_id,
      paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null),
    })
    return c.json({
      status: outcome.status,
      purchase: outcome.status === 'owing' ? serializeOpenPurchase(outcome.purchase) : null,
      receipt:
        outcome.status === 'granted' && outcome.receipt
          ? { id: outcome.receipt.id, number: outcome.receipt.number }
          : null,
    })
  })

export default app
