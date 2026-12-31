/**
 * What a package purchase costs and what happens next (§5, §10, §11).
 *
 * The route asks this and formats the answer. Deciding the price of a plan plus
 * its Add-On, and deciding that a purchase with nothing left to charge skips the
 * payment provider and grants immediately, are domain rules — held here so the
 * client path and the webhook that follows it cannot drift apart.
 */
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db'
import { classPackages, ptPackages } from '../../db/schema/packages'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { toCents } from '../../shared/money'
import {
  grantsWithoutPaying,
  saleDescription,
  type CheckoutLine,
  type CheckoutQuote,
} from '../billing/checkout-session'
import { openSettledPurchase } from '../billing/purchases'
import { billToFor, type BillingAddress } from '../billing-details/billing-details'
import {
  promoCodeReduction,
  promotionReduction,
  saleLine,
  type LineReduction,
  type PurchaseLine,
} from '../billing/purchase-lines'
import { tenantBusinessName } from '../tenants/mail-identity'
import { bestPrice, listActivePromotionsFor } from './promotions'
import { applyPromoCode, type AppliedPromoCode } from './promo-redemption'
import { classPackageTerms, ptPackageTerms, soldTermsMetadata, type SoldTerms } from './sold-terms'
import {
  assertPurchasableLocation,
  grantFreePurchase,
  priceCrossLocationForNewPlan,
  purchaseFreeTrial,
  quoteCrossLocationAddOn,
  resolveBoundInstructor,
} from './purchase'
import { assertTrialEligible, trialTypeOf } from './trial-standing'

/**
 * The lines a plan-plus-Add-On purchase charges, and the charge itself. Pure, so
 * the property the Add-On depends on is checkable without a database: the Add-On
 * is a Global Policy rate, not a product — `promo_code_products` has nothing to
 * attach to, so a code discounts the plan line only and the rate is never
 * quietly shaved (§5, story 96).
 */
export function purchaseLines(args: {
  planName: string
  /** The studio doing the selling — what a member sees on their statement. */
  studioName: string
  /** The plan's price after any Promotion and any Promo Code. */
  planSgd: string
  /** The Add-On bought alongside the plan, or null when it was not. */
  crossLocationSgd: string | null
  promoCode?: string | null
}): { lines: CheckoutLine[]; planCents: number; crossLocationCents: number; totalCents: number } {
  const planCents = toCents(args.planSgd)
  const crossLocationCents = args.crossLocationSgd ? toCents(args.crossLocationSgd) : 0
  const lines: CheckoutLine[] = []
  // A plan a discount took to zero beside a paid Add-On still charges: the plan
  // line is dropped rather than sent at zero, which Stripe refuses.
  if (planCents > 0) {
    lines.push({
      name: args.planName,
      description: saleDescription(args.studioName, args.promoCode),
      amountCents: planCents,
    })
  }
  // Its own line, never folded into the plan — that fold is what would make "is
  // the Add-On selling?" unanswerable (§15).
  if (crossLocationCents > 0) {
    lines.push({
      name: 'Cross-Location Add-On',
      description: 'Covers both studios for the length of this plan',
      amountCents: crossLocationCents,
    })
  }
  return { lines, planCents, crossLocationCents, totalCents: planCents + crossLocationCents }
}

/**
 * The same sale as the Purchase records it: the plan at its List Price
 * with what came off it, and the Add-On as its months at the studio's rate. A
 * plan line a discount took to zero stays here, unlike the provider's lines:
 * the Receipt says what was bought, and the plan was.
 */
function packageSaleLines(args: {
  planName: string
  listPriceSgd: string
  reductions: Array<LineReduction | null>
  crossLocation: { months: number; rateSgd: string } | null
}): PurchaseLine[] {
  const lines = [saleLine({ description: args.planName, listPriceSgd: args.listPriceSgd, reductions: args.reductions })]
  if (args.crossLocation) {
    lines.push(
      saleLine({
        description: 'Cross-Location Add-On',
        listPriceSgd: args.crossLocation.rateSgd,
        quantity: args.crossLocation.months,
      }),
    )
  }
  return lines
}

interface PackageCheckoutInput {
  /** Whose catalogue is being bought from, and where the grant lands. */
  tenantId: string
  clientId: string
  packageKind: 'class' | 'pt'
  packageId: string
  promoCode?: string
  /** Home Location — required for an Unlimited Plan, refused for anything else (§1). */
  locationId?: string
  /**
   * The instructor picked for an Instructor-Bound PT package — required
   * for one, refused for anything else. It rides provider session metadata to
   * the grant, exactly as `locationId` does.
   */
  instructorId?: string
  /** Buy the Cross-Location Add-On with the plan — one session, two line items (§5). */
  crossLocationAddOn?: boolean
  /**
   * The member's chosen Billing details, resolved as theirs. A sale
   * granted on the spot is billed to them here; a paid one carries them to the
   * Purchase its checkout session opens. Null for a trial that named none.
   */
  billTo: BillingAddress | null
}

/** Is this one of the studio's trials? Read from the catalogue, never from the request. */
async function isTrialPackage(tenantId: string, packageKind: 'class' | 'pt', packageId: string): Promise<boolean> {
  const table = packageKind === 'class' ? classPackages : ptPackages
  const [pkg] = await db
    .select({ isTrial: table.isTrial })
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.id, packageId), isNull(table.deletedAt)))
    .limit(1)
  return pkg?.isTrial ?? false
}

/**
 * Who a class or PT package checkout bills. A trial, free or paid, may name no
 * Billing details: somebody trying the studio is not asked for an address, and
 * the Receipt bills them by name and email. Everything else needs a set
 * (`billToFor`), and so does a trial bought with the Cross-Location Add-On,
 * which is a sale of its own. A set that is named is used, trial or not.
 */
export async function billToForPackage(
  input: Pick<PackageCheckoutInput, 'tenantId' | 'clientId' | 'packageKind' | 'packageId' | 'crossLocationAddOn'> & {
    billingDetailsId: string | undefined
  },
): Promise<BillingAddress | null> {
  const { tenantId, clientId, packageKind, packageId, crossLocationAddOn, billingDetailsId } = input
  if (!billingDetailsId && !crossLocationAddOn && (await isTrialPackage(tenantId, packageKind, packageId))) return null
  return billToFor(tenantId, clientId, billingDetailsId)
}

type PackageCheckout = CheckoutQuote<{ clientPackageId: string }>

export async function beginPackageCheckout(input: PackageCheckoutInput): Promise<PackageCheckout> {
  const { tenantId, clientId, packageKind, packageId, locationId, instructorId } = input

  let packageName: string
  let appliedPromotionId: string | null = null
  let effectivePriceSgd: string
  let productType: 'class_package' | 'pt_package'
  /** The Promotion that lowered the price, for the Purchase's line. */
  let promotion: LineReduction | null = null
  /** The Add-On bought alongside the plan — its own line item and its own money. */
  let crossLocation: { months: number; rateSgd: string; priceSgd: string } | null = null
  let terms: SoldTerms

  if (packageKind === 'class') {
    const [pkg] = await db
      .select()
      .from(classPackages)
      .where(
        and(
          eq(classPackages.tenantId, tenantId),
          eq(classPackages.id, packageId),
          isNull(classPackages.deletedAt),
        ),
      )
      .limit(1)
    if (!pkg) throw new NotFoundError('class_package_not_found')
    if (pkg.status !== 'active') throw new BadRequestError('class_package_not_active')

    // The grant applies these same rules, but only once the webhook fires — by
    // then the member has paid, and a refusal there charges them for nothing.
    // Same rule, run before Stripe.
    assertPurchasableLocation(pkg.kind, locationId)
    // No class package is ever Instructor-Bound, so this only ever refuses —
    // but it refuses HERE rather than letting a stray pick reach the grant and
    // fail after the charge.
    await resolveBoundInstructor(tenantId, pkg.kind, false, instructorId)

    // The Add-On on a plan being bought now (§5). A new plan has its whole
    // Duration ahead of it whether it starts today or waits Dormant, so it
    // prices at the stored Duration with no arithmetic.
    if (input.crossLocationAddOn) {
      crossLocation = await priceCrossLocationForNewPlan(
        tenantId,
        pkg.kind,
        pkg.durationMonths,
        locationId,
      )
    }

    const promos = await listActivePromotionsFor(tenantId, 'class_package', [pkg.id])
    const eff = bestPrice(pkg.priceSgd, promos[pkg.id] ?? [])
    promotion = promotionReduction(promos[pkg.id] ?? [], eff.appliedPromotionId, eff.effectivePriceSgd)

    // A trial: for a member new to group classes in its Entity, once. Gate
    // BEFORE any charge.
    if (pkg.isTrial) {
      await assertTrialEligible(tenantId, clientId, pkg.entityId, 'group')
      // A $0 trial is granted immediately (no Stripe). A priced trial falls
      // through to the standard paid-class-package Checkout below, and so does
      // a free Unlimited trial bought with the Cross-Location Add-On: the
      // Add-On is its own money, which only that path charges and grants.
      if (!crossLocation && grantsWithoutPaying(toCents(eff.effectivePriceSgd))) {
        // Nothing for a code to reduce, but a bad one is refused here as it is
        // on every other checkout, never ignored.
        if (input.promoCode) {
          await applyPromoCode({
            tenantId,
            codeText: input.promoCode,
            clientId,
            product: { productType: 'class_package', productId: pkg.id },
            productName: pkg.name,
            basePriceSgd: eff.effectivePriceSgd,
          })
        }
        // A sale is a sale whether or not money moved: the Purchase opens and
        // closes here, because a total of zero leaves nothing outstanding.
        // Opened before the grant, so the confirmation carries its Receipt; a
        // grant refused below takes it back with the request's transaction.
        const sale = await openSettledPurchase({
          tenantId,
          clientId,
          kind: 'class_package',
          metadata: { kind: 'class_package', client_id: clientId, package_id: pkg.id },
          lines: [saleLine({ description: pkg.name, listPriceSgd: pkg.priceSgd, reductions: [promotion] })],
          billTo: input.billTo,
        })
        const result = await purchaseFreeTrial(tenantId, clientId, pkg.id, sale.id, locationId ?? null)
        return { outcome: 'granted', clientPackageId: result.clientPackageId }
      }
    }

    packageName = pkg.name
    appliedPromotionId = eff.appliedPromotionId
    effectivePriceSgd = eff.effectivePriceSgd
    productType = 'class_package'
    terms = classPackageTerms(pkg)
  } else {
    const [pkg] = await db
      .select()
      .from(ptPackages)
      .where(
        and(
          eq(ptPackages.tenantId, tenantId),
          eq(ptPackages.id, packageId),
          isNull(ptPackages.deletedAt),
        ),
      )
      .limit(1)
    if (!pkg) throw new NotFoundError('pt_package_not_found')
    if (pkg.status !== 'active') throw new BadRequestError('pt_package_not_active')
    assertPurchasableLocation('pt', locationId)
    // The binding rule, run before the provider. The grant runs it again on the
    // roster as it stands then; this is the run that stops a member paying for
    // a purchase that was never going to land.
    await resolveBoundInstructor(tenantId, 'pt', pkg.instructorBound, instructorId)
    // A PT trial: for a member new to its session type in its Entity, once.
    // Before any charge; a free one then takes the zero-total path below.
    if (pkg.isTrial) {
      await assertTrialEligible(tenantId, clientId, pkg.entityId, trialTypeOf({ kind: 'pt', sessionType: pkg.sessionType }))
    }
    if (input.crossLocationAddOn) await priceCrossLocationForNewPlan(tenantId, 'pt', null, null)

    const promos = await listActivePromotionsFor(tenantId, 'pt_package', [pkg.id])
    const eff = bestPrice(pkg.priceSgd, promos[pkg.id] ?? [])
    promotion = promotionReduction(promos[pkg.id] ?? [], eff.appliedPromotionId, eff.effectivePriceSgd)
    packageName = pkg.name
    appliedPromotionId = eff.appliedPromotionId
    effectivePriceSgd = eff.effectivePriceSgd
    productType = 'pt_package'
    terms = ptPackageTerms(pkg)
  }

  // The Promo Code stacks on top of the automatic Promotion, which is already
  // baked into `effectivePriceSgd`. Claiming the place is what refuses a code
  // that has run out HERE rather than after payment; a bad code is refused too,
  // never ignored into a full-price charge.
  let applied: AppliedPromoCode | null = null
  if (input.promoCode) {
    applied = await applyPromoCode({
      tenantId,
      codeText: input.promoCode,
      clientId,
      product: { productType, productId: packageId },
      productName: packageName,
      basePriceSgd: effectivePriceSgd,
      // The Add-On is charged whatever the code does to the plan, so a code
      // that zeroes the plan beside it is Held for that payment, not spent now.
      alongsideCents: crossLocation ? toCents(crossLocation.priceSgd) : 0,
    })
  }

  // The effective price comes from the pure module, which already floored the
  // discount at zero — re-deriving it here would be a second opinion free to
  // disagree with the one frozen onto the Redemption.
  const crossLocationSgd = crossLocation?.priceSgd ?? null
  const charge = purchaseLines({
    planName: packageName,
    studioName: await tenantBusinessName(tenantId),
    planSgd: applied?.effectivePriceSgd ?? effectivePriceSgd,
    crossLocationSgd,
    promoCode: applied?.code,
  })
  const lines = packageSaleLines({
    planName: packageName,
    listPriceSgd: terms.listPriceSgd,
    reductions: [promotion, promoCodeReduction(applied)],
    crossLocation,
  })

  // A discount that takes the total to zero skips the payment provider entirely
  // and grants immediately — the same path a free trial pass takes. The
  // Redemption was already written straight to `consumed`, because there is no
  // webhook coming to flip it.
  if (grantsWithoutPaying(charge.totalCents)) {
    // Opened before the grant, so the confirmation carries its Receipt.
    const sale = await openSettledPurchase({
      tenantId,
      clientId,
      kind: productType,
      metadata: {
        kind: productType,
        package_id: packageId,
        client_id: clientId,
        promo_code_id: applied?.promoCodeId ?? '',
        applied_promotion_id: appliedPromotionId ?? '',
        location_id: locationId ?? '',
      },
      lines,
      billTo: input.billTo,
    })
    const granted = await grantFreePurchase(tenantId, sale.id, {
      clientId,
      // A grant no money paid for: the Purchase this opens beside it is closed
      // the moment it exists, so there is nothing on it for a Refund to return.
      purchaseId: null,
      amountSgd: '0.00',
      packageKind,
      packageId,
      appliedPromotionId,
      appliedPromoCodeId: applied?.promoCodeId ?? null,
      locationId: locationId ?? null,
      // The free path carries the pick directly — there is no provider session
      // for it to ride on, and a package bound only when a card was charged is
      // the drift this pick exists to prevent.
      instructorId: instructorId ?? null,
      crossLocationPaidSgd: crossLocationSgd,
    })
    return { outcome: 'granted', clientPackageId: granted.clientPackageId }
  }

  return {
    outcome: 'checkout',
    lines: charge.lines,
    purchaseLines: lines,
    expiresAt: applied?.holdExpiresAt ?? null,
    metadata: {
      kind: productType,
      package_id: packageId,
      client_id: clientId,
      promo_code: applied?.code ?? '',
      promo_code_id: applied?.promoCodeId ?? '',
      promo_discount_sgd: applied?.discountSgd ?? '0.00',
      applied_promotion_id: appliedPromotionId ?? '',
      ...soldTermsMetadata(terms),
      location_id: locationId ?? '',
      instructor_id: instructorId ?? '',
      // The plan's money and the Add-On's money, split without overlap: the two
      // together are the charge, and each stays separately reportable.
      amount_sgd: (charge.planCents / 100).toFixed(2),
      cross_location_sgd: crossLocationSgd ?? '',
    },
  }
}

/**
 * The Add-On bought later against a plan the member already holds (§5). Its own
 * session, told apart by the `kind` metadata, which names the plan the webhook
 * must fill the column on. It carries no Promo Code and can never be free: the
 * Global Policy rate is what it is, so nothing left to charge is a refusal here
 * rather than a grant.
 */
export async function beginCrossLocationCheckout(
  tenantId: string,
  clientId: string,
  clientPackageId: string,
): Promise<{ lines: CheckoutLine[]; purchaseLines: PurchaseLine[]; metadata: Record<string, string> }> {
  // Refuses a plan that is not the member's, not this studio's, not Unlimited,
  // not live, or already carrying one — before Stripe, never after.
  const quote = await quoteCrossLocationAddOn(tenantId, clientId, clientPackageId)
  const totalCents = toCents(quote.priceSgd)
  if (grantsWithoutPaying(totalCents)) throw new BadRequestError('cross_location_nothing_to_charge')
  return {
    lines: [
      {
        name: 'Cross-Location Add-On',
        description: `${quote.months} month${quote.months === 1 ? '' : 's'} × $${quote.rateSgd}`,
        amountCents: totalCents,
      },
    ],
    purchaseLines: [saleLine({ description: 'Cross-Location Add-On', listPriceSgd: quote.rateSgd, quantity: quote.months })],
    metadata: {
      kind: 'cross_location_add_on',
      client_id: clientId,
      client_package_id: clientPackageId,
      amount_sgd: quote.priceSgd,
    },
  }
}
