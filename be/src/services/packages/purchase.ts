import { and, eq, gt, isNull, or, sql } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { clientPackages, classPackages, ptPackages } from '../../db/schema/packages'
import { isUniqueViolation } from '../../db/unique-violation'
import { now as clockNow } from '../../lib/clock'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { sendPackagePurchaseEmail } from '../notifications/send-purchase-email'
import { globalPolicy } from '../../db/schema/policy'
import { listLocations } from '../catalog/locations'
import { listPtInstructors } from '../schedule/client-catalog'
import { bestPrice, listActivePromotionsFor } from './promotions'
import { isVoided, packageHolds, refuseIfOnHold, type Tx } from './ledger'
import { computeActive, crossLocationMonths, crossLocationPriceSgd } from './validity'
import { classPackageTerms, ptPackageTerms, soldTermsForKind, type SoldTerms } from './sold-terms'
import { logger } from '../../shared/logger'
import { assertNoTrialInEntity, trialTypeOf, type TrialType } from './trial-standing'

/**
 * The client's live Unlimited Plans. Live means active and either Activated with
 * an expiry still ahead, or Dormant and waiting — both are plans the member owns,
 * so a purchase on top of either is a renewal (§3).
 *
 * Exported because an admin's Home Location change (§7) moves exactly this set —
 * a second copy of "which plans are live" is drift the §6 rule cannot afford.
 * Takes the handle so a caller inside a transaction sees its own writes.
 */
export async function liveUnlimited(
  tenantId: string,
  clientId: string,
  now: Date,
  handle: typeof db | Tx = db,
): Promise<{ id: string; expiresAt: Date | null; locationId: string | null }[]> {
  return handle
    .select({
      id: clientPackages.id,
      expiresAt: clientPackages.expiresAt,
      locationId: clientPackages.locationId,
    })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.clientId, clientId),
        isLiveUnlimited(now),
      ),
    )
}

/** The one reading of "live Unlimited Plan" — Activated and unexpired, or Dormant. */
function isLiveUnlimited(now: Date) {
  return and(
    eq(clientPackages.kind, 'unlimited'),
    eq(clientPackages.active, true),
    or(isNull(clientPackages.expiresAt), gt(clientPackages.expiresAt, now)),
  )
}

/**
 * How many live Unlimited Plans call this Location home.
 * Informational only — the admin archiving the Location sees what it strands,
 * archiving is never blocked by it. Same reading of "live" as `liveUnlimited`,
 * because a second one is exactly the drift §6 cannot afford.
 */
export async function countLiveUnlimitedAtLocation(
  tenantId: string,
  locationId: string,
  now: Date,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.locationId, locationId),
        isLiveUnlimited(now),
      ),
    )
  return row?.count ?? 0
}

type PackageKind = 'credit_bundle' | 'unlimited' | 'pt'

/**
 * The Home Location this purchase lands on — null for every kind that has none.
 * Pure, so the grant and the checkout that precedes it apply exactly the same
 * rules (§1).
 *
 * A member may hold any number of Unlimited Plans, homed wherever they like
 * (be/docs/adr/0010): several run at once and the member picks which one pays,
 * so a plan for another Location no longer has anything to collide with. The
 * Cross-Location Add-On stays the way to make one plan Cover every Location.
 */
export function locationForPurchase(kind: PackageKind, locationId: string | null | undefined): string | null {
  if (kind !== 'unlimited') {
    if (locationId) throw new BadRequestError('location_only_applies_to_unlimited')
    return null
  }
  if (!locationId) throw new BadRequestError('unlimited_requires_location')
  return locationId
}

/**
 * The **Bound Instructor** this purchase lands on — null for every package that
 * has none. The Home Location rule read across to PT: pure, so the grant and
 * the checkout that precedes it refuse exactly the same purchases, and a
 * refusal never arrives after the member has been charged.
 *
 * `instructorBound` is the catalogue row's flag, read at purchase. It is not
 * copied onto the purchased row — the stored instructor id IS the binding, so
 * an admin can bind a package sold open later without a second flag to keep in
 * step, and flipping the catalogue flag moves future sales only.
 *
 * `ptInstructorIds` is the same set the checkout picker is fed from, so a
 * member cannot pick anybody the rule would then refuse. Someone who has left,
 * or may not Manage PT sessions, is not in it: the studio may not sell sessions
 * with an instructor who will not teach them.
 */
export function instructorForPurchase(
  kind: PackageKind,
  instructorBound: boolean,
  instructorId: string | null | undefined,
  ptInstructorIds: string[],
): string | null {
  // An unbound package — and every kind that is not PT at all — asks the member
  // nothing, so a choice arriving on one is a mistake rather than a preference
  // to honour quietly. The two kinds of PT package stay distinct.
  if (kind !== 'pt' || !instructorBound) {
    if (instructorId) throw new BadRequestError('instructor_only_applies_to_bound_pt')
    return null
  }
  if (!instructorId) throw new BadRequestError('pt_bound_requires_instructor')
  if (!ptInstructorIds.includes(instructorId)) {
    throw new BadRequestError('instructor_not_active')
  }
  return instructorId
}

export type BoundInstructorRefusal =
  | 'bound_instructor_requires_pt'
  | 'instructor_not_active'
  | 'bound_instructor_unchanged'

export type BoundInstructorChange =
  | { ok: true; instructorId: string | null }
  | { ok: false; refusal: BoundInstructorRefusal }

/**
 * What an admin may change a purchased package's **Bound Instructor** to
 * — a different question from `instructorForPurchase`, which decides what the
 * studio may sell. Two things are true here that are not true at checkout: an
 * admin may clear the binding, and there is a current value to compare against.
 *
 * A no-op is a refusal rather than a quiet success. The change writes a row to
 * the member's adjustment history, and a history that gains a row recording no
 * change is worse than one that never gained it.
 *
 * `ptInstructorIds` gates only the instructor being moved TO. A package bound
 * to somebody since archived or switched off stays bound (§39), so
 * their absence from the roster must never be what stops an admin rebinding or
 * clearing it.
 */
export function boundInstructorChange(
  kind: PackageKind,
  currentInstructorId: string | null,
  nextInstructorId: string | null,
  ptInstructorIds: string[],
): BoundInstructorChange {
  // The kind decides first. Answering "unchanged" for a Credit Bundle would
  // imply the action exists for it and simply had nothing to do.
  if (kind !== 'pt') return { ok: false, refusal: 'bound_instructor_requires_pt' }
  if (nextInstructorId && !ptInstructorIds.includes(nextInstructorId)) {
    return { ok: false, refusal: 'instructor_not_active' }
  }
  if (currentInstructorId === nextInstructorId) {
    return { ok: false, refusal: 'bound_instructor_unchanged' }
  }
  return { ok: true, instructorId: nextInstructorId }
}

export type HomeLocationRefusal =
  | 'home_location_requires_unlimited'
  | 'home_location_unchanged'
  | 'home_location_plan_not_live'

export type HomeLocationMove =
  | { ok: true; moveIds: string[] }
  | { ok: false; refusal: HomeLocationRefusal }

/**
 * Which of a member's plans an admin's Home Location change moves (§7). Here
 * beside `locationForPurchase` because it is the same rule read backwards: a
 * purchase may not leave two live plans disagreeing about their Location, so a
 * correction may not either. Move only the Activated plan and the Dormant
 * renewal keeps the old Location, and the next booking there activates the
 * second plan — the hole §6 closes, re-opened from the other side.
 *
 * `livePlans` carries the member's live Unlimited Plans (active, and either
 * Activated with an expiry ahead or Dormant) — the same set the renewal rule
 * counts. A plan outside it is history and is refused rather than rewritten.
 *
 * Bookings are not this function's business and are not the service's either:
 * a plan's Location moving leaves every booking made against it standing,
 * including the ones at the Location being left (story 130).
 *
 * Pure, and refusals are returned rather than thrown, so the rule is checkable
 * without a database; `adjust.ts` maps them to the project's typed errors.
 */
export function homeLocationMove(
  kind: PackageKind,
  clientPackageId: string,
  livePlans: { id: string; locationId: string | null }[],
  toLocationId: string,
): HomeLocationMove {
  if (kind !== 'unlimited') return { ok: false, refusal: 'home_location_requires_unlimited' }
  const target = livePlans.find(p => p.id === clientPackageId)
  if (!target) return { ok: false, refusal: 'home_location_plan_not_live' }
  // Unchanged means *every* live plan already sits there. Testing the aimed-at
  // plan alone would refuse the one case this route has to be able to fix: two
  // live plans that disagree, aimed at the one already at the destination.
  if (livePlans.every(p => p.locationId === toLocationId)) {
    return { ok: false, refusal: 'home_location_unchanged' }
  }
  return { ok: true, moveIds: livePlans.map(p => p.id) }
}

/**
 * `locationForPurchase`, run by checkout BEFORE Stripe: the grant applies the
 * same rule, but only once the webhook fires, and a refusal there charges a
 * member for nothing.
 */
export function assertPurchasableLocation(kind: PackageKind, locationId: string | null | undefined): void {
  locationForPurchase(kind, locationId)
}

/**
 * `instructorForPurchase` against the Tenant's roster. The ONE place the rule
 * meets the database, called by the checkout and by a grant decided on the
 * spot — checkout for the refusal (a rule that only fires in the webhook has
 * already charged the member) and a comp for the id it stores. The webhook's
 * grant does not ask again: see `GrantPackageInput.alreadySold`.
 *
 * The roster comes from the same listing that feeds the checkout picker, so the
 * picker can never offer somebody the rule would then refuse. It is read only
 * when there is a pick to check against it: an unbound package with no pick is
 * settled by the pure rule alone.
 */
export async function resolveBoundInstructor(
  tenantId: string,
  kind: PackageKind,
  instructorBound: boolean,
  instructorId: string | null | undefined,
): Promise<string | null> {
  const roster =
    kind === 'pt' && instructorBound && instructorId
      ? (await listPtInstructors(tenantId)).map(i => i.id)
      : []
  return instructorForPurchase(kind, instructorBound, instructorId, roster)
}

/**
 * The **Cross-Location Add-On** rate as it stands right now (§5). Read once, at
 * checkout — the price charged is frozen onto the plan, so a later repricing
 * moves future purchases only and never restates what was sold.
 */
export async function readCrossLocationRateSgd(tenantId: string): Promise<string> {
  // `global_policy` holds one row per tenant now, so an unqualified `limit(1)`
  // would price this against whichever studio's row came back first.
  const [row] = await db
    .select({ rate: globalPolicy.crossLocationRateSgd })
    .from(globalPolicy)
    .where(eq(globalPolicy.tenantId, tenantId))
    .limit(1)
  if (!row) throw new NotFoundError('policy_not_seeded')
  return row.rate
}

/**
 * Refuse an Add-On that would add nothing: the studio has no open Location
 * besides the plan's Home Location. An archived one runs no classes, so it
 * does not count.
 */
async function assertAnotherLocation(tenantId: string, homeLocationId: string | null | undefined): Promise<void> {
  const open = await listLocations(tenantId, { includeArchived: false })
  if (!open.some(l => l.id !== homeLocationId)) {
    throw new BadRequestError('cross_location_nothing_to_charge', {
      message: 'This studio has no other location for the add-on to cover.',
    })
  }
}

/**
 * The Add-On's price on a plan being bought right now (§5). A new plan has its
 * whole Duration ahead of it whether its clock starts today or it waits Dormant,
 * so it prices at the stored Duration with no arithmetic. `homeLocationId` is
 * the Location the plan is being bought for.
 *
 * Here rather than in the checkout route so the rule cannot drift from the one
 * `quoteCrossLocationAddOn` applies to a plan the member already holds. The
 * months and the rate come back beside the price, which is what a Purchase's
 * Add-On line is made of.
 */
export async function priceCrossLocationForNewPlan(
  tenantId: string,
  kind: PackageKind,
  durationMonths: number | null,
  homeLocationId: string | null | undefined,
): Promise<{ months: number; rateSgd: string; priceSgd: string }> {
  if (kind !== 'unlimited') throw new BadRequestError('cross_location_requires_unlimited')
  if (durationMonths == null) throw new BadRequestError('unlimited_requires_duration_months')
  await assertAnotherLocation(tenantId, homeLocationId)
  const rateSgd = await readCrossLocationRateSgd(tenantId)
  return { months: durationMonths, rateSgd, priceSgd: crossLocationPriceSgd(durationMonths, rateSgd) }
}

export interface CrossLocationQuote {
  clientPackageId: string
  months: number
  rateSgd: string
  priceSgd: string
}

/**
 * Price an Add-On against a plan the member already holds, and refuse everything
 * that cannot carry one. Run BEFORE Stripe: a refusal after payment charges a
 * member for nothing.
 *
 * The plan must be the member's own, an Unlimited Plan, still live, not being
 * refunded, and without an Add-On already — one per plan, never two (§5). And
 * the studio must have another open Location for it to add.
 */
export async function quoteCrossLocationAddOn(
  tenantId: string,
  clientId: string,
  clientPackageId: string,
  now: Date = clockNow(),
): Promise<CrossLocationQuote> {
  const [plan] = await db
    .select()
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.id, clientPackageId),
        eq(clientPackages.clientId, clientId),
      ),
    )
    .limit(1)
  if (!plan) throw new NotFoundError('client_package_not_found')
  if (plan.kind !== 'unlimited') throw new BadRequestError('cross_location_requires_unlimited')
  if (!plan.active || (plan.expiresAt !== null && plan.expiresAt <= now)) {
    throw new BadRequestError('cross_location_plan_not_live')
  }
  if (plan.crossLocationPaidSgd !== null) {
    throw new ConflictError('cross_location_already_added')
  }
  // The plan is on its way out, and an Add-On is a Purchase of its own: the
  // plan's Refund would not give its money back. A disputed one may be.
  await refuseIfOnHold(db, tenantId, plan.id, {
    package_refund_in_progress: "That package is being refunded, so an add-on can't be bought for it.",
    package_payment_disputed: "The payment for that package is being disputed, so an add-on can't be bought for it.",
  })
  await assertAnotherLocation(tenantId, plan.locationId)
  const rateSgd = await readCrossLocationRateSgd(tenantId)
  // A Dormant plan prices at its full stored Duration; an Activated one at the
  // whole months it has left, part months rounded up.
  const months = crossLocationMonths(plan, now)
  return { clientPackageId: plan.id, months, rateSgd, priceSgd: crossLocationPriceSgd(months, rateSgd) }
}

/**
 * Fill the Add-On column on a plan that has just been paid for. Guarded on the
 * column still being null, so a redelivered webhook cannot overwrite a price
 * with a second one — the same idempotency `grantPackage` gets from the payment
 * intent, which a standalone Add-On has nowhere to store.
 *
 * Returns false when the plan already carried one. Checkout refuses a second
 * Add-On, but two sessions opened at once both pass that check, and only one of
 * them can land — the caller must not report the loser as delivered.
 *
 * Refuses 409 `cross_location_plan_not_live` when the plan was refunded, or is
 * being, its PayNow confirmation undone, or its complimentary grant removed,
 * while the Add-On was being paid for: it would cover nothing. The plan is held
 * first, so a Refund voiding it at the same moment goes wholly before this or
 * wholly after.
 */
export async function applyCrossLocationAddOn(
  tenantId: string,
  clientId: string,
  clientPackageId: string,
  amountSgd: string,
): Promise<boolean> {
  const [plan] = await db
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
    .for('update')
  const ending =
    !plan ||
    (await isVoided(db, tenantId, clientPackageId)) ||
    (await packageHolds(db, tenantId, [clientPackageId])).get(clientPackageId) === 'package_refund_in_progress'
  if (ending) throw new ConflictError('cross_location_plan_not_live')

  const rows = await db
    .update(clientPackages)
    .set({ crossLocationPaidSgd: amountSgd })
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.id, clientPackageId),
        // Scoped to the payer, exactly as every other package write is — the id
        // arrives off session metadata and is never trusted on its own.
        eq(clientPackages.clientId, clientId),
        isNull(clientPackages.crossLocationPaidSgd),
      ),
    )
    .returning({ id: clientPackages.id })
  return rows.length > 0
}

export interface GrantPackageInput {
  clientId: string
  /**
   * The Purchase that bought this plan — null for a free trial or an admin
   * grant, which are grants no sale paid for. A Purchase settled by two cards
   * is still one sale to point at.
   */
  purchaseId: string | null
  /** amount actually paid in SGD as "120.00" string. "0.00" for free trial. */
  amountSgd: string
  packageKind: 'class' | 'pt'
  /** id of class_packages or pt_packages row */
  packageId: string
  /** frozen promotion id (computed from best-price-wins). null if none applied. */
  appliedPromotionId?: string | null
  /** frozen Promo Code the member typed (§11). null if none. */
  appliedPromoCodeId?: string | null
  /**
   * Home Location — the one Location an Unlimited Plan Covers (§1). Required for
   * `unlimited` and refused for every other kind. This is the grant path that
   * stores whatever was picked at checkout.
   */
  locationId?: string | null
  /**
   * The Cross-Location Add-On bought in the same session as the plan (§5) — the
   * amount paid for it, written in this same insert. Null means Home Location
   * only. Refused for every kind that has no Home Location to extend.
   */
  crossLocationPaidSgd?: string | null
  /**
   * The instructor the member picked at checkout for an Instructor-Bound PT
   * package. Required for one, refused for anything else. It reaches
   * here off the provider's session metadata on a card payment and straight
   * from checkout on a purchase a discount took to zero — one rule, both paths.
   */
  instructorId?: string | null
  /**
   * A **Complimentary Package** — given by an admin at no charge rather
   * than sold. Stated by the caller, never inferred from `amountSgd` being
   * zero: a $0 catalogue item and a Promo Code that took a sale to zero are
   * paid 0 too, and Finance must keep counting those in Gross.
   */
  complimentary?: boolean
  /**
   * The member has already paid for this: the webhook's grant, on the payment
   * that settled the Purchase. Checkout applied every rule about what the
   * studio may sell before the member was charged, and what has changed since
   * — the package archived or deleted, the instructor they picked archived —
   * stops new sales but cannot unmake this one. Refusing here would roll back
   * the payment row with it and leave the money recorded nowhere. So the
   * catalogue row is read whatever its status, and the Bound Instructor is the
   * one picked at checkout, kept bound and visibly archived as any other is.
   * The Admin can still refund it.
   *
   * `metadata` is the Purchase's own copy of what checkout froze, so an Admin
   * edit to the package since cannot change what the member bought either. It
   * is read against the package's kind (`soldTermsForKind`): a sale checked out
   * before checkout froze its terms is granted from the catalogue row, and
   * terms that are present but incomplete or malformed throw
   * `CorruptSoldTermsError`, granting nothing.
   *
   * Absent for every grant decided on the spot — a comp, a free trial, a sale
   * a discount took to zero — which refuse exactly as before.
   */
  alreadySold?: { metadata: Record<string, string> }
  /** When it was paid for, which for a payment delivered late is not now. */
  soldAt?: Date
}

/**
 * Insert a client_packages row from a purchased catalogue package. Used by:
 *  - billing webhook (Stripe-paid purchases)
 *  - free trial pass purchase
 *  - a package staff add (`staff-sale.ts`)
 *
 * Throws ConflictError('trial_already_used') for a trial when the member already
 * holds one in the trial's Entity (`assertNoTrialInEntity`).
 *
 * `created` says whether THIS call inserted the row (§13). It is what the
 * confirmation email is gated on: the Purchase's unique index already decides
 * who wins a redelivery, and this merely surfaces a fact the function already
 * knows. Using the email log instead would mean a new
 * column, a migration and an index to answer the same question.
 */
export async function grantPackage(
  tenantId: string,
  input: GrantPackageInput,
): Promise<{ clientPackageId: string; created: boolean }> {
  const now = clockNow()

  // Idempotency — if a package was already granted for this sale, return it
  // instead of inserting a duplicate. The webhook and the confirmation-page
  // sync-session fallback can both fire for one purchase, and a
  // purchase may be settled by more than one payment, so the sale is the key
  // rather than whichever payment happened to arrive last.
  if (input.purchaseId) {
    const existingId = await packageForPurchase(tenantId, input.purchaseId)
    if (existingId) return { clientPackageId: existingId, created: false }
  }

  let kind: PackageKind
  let sourceClassPackageId: string | null = null
  let sourcePtPackageId: string | null = null
  /** The Entity of the catalogue package: where a trial is judged. */
  let entityId: string | null = null
  /** The catalogue package is a trial, and the type it is a trial of. */
  let isTrial = false
  let trialType: TrialType = 'group'
  let catalogueTerms: SoldTerms
  /** The catalogue's Instructor-Bound flag, read at purchase — never a class package's. */
  let instructorBound = false

  if (input.packageKind === 'class') {
    const [row] = await db
      .select()
      .from(classPackages)
      .where(
        and(
          eq(classPackages.tenantId, tenantId),
          eq(classPackages.id, input.packageId),
          input.alreadySold ? undefined : isNull(classPackages.deletedAt),
        ),
      )
      .limit(1)
    if (!row) throw new NotFoundError('class_package_not_found')
    if (!input.alreadySold && row.status !== 'active') throw new BadRequestError('class_package_not_active')
    kind = row.kind
    sourceClassPackageId = row.id
    entityId = row.entityId
    isTrial = row.isTrial
    catalogueTerms = classPackageTerms(row)
  } else {
    const [row] = await db
      .select()
      .from(ptPackages)
      .where(
        and(
          eq(ptPackages.tenantId, tenantId),
          eq(ptPackages.id, input.packageId),
          input.alreadySold ? undefined : isNull(ptPackages.deletedAt),
        ),
      )
      .limit(1)
    if (!row) throw new NotFoundError('pt_package_not_found')
    if (!input.alreadySold && row.status !== 'active') throw new BadRequestError('pt_package_not_active')
    kind = 'pt'
    sourcePtPackageId = row.id
    entityId = row.entityId
    isTrial = row.isTrial
    trialType = trialTypeOf({ kind: 'pt', sessionType: row.sessionType })
    catalogueTerms = ptPackageTerms(row)
    instructorBound = row.instructorBound
  }
  const soldTerms = input.alreadySold ? soldTermsForKind(input.alreadySold.metadata, kind) : null
  if (input.alreadySold && !soldTerms) {
    logger.info(
      { purchaseId: input.purchaseId, packageId: input.packageId },
      'stripe-webhook: a sale checked out before its terms were frozen is granted from the catalogue row',
    )
  }
  const terms = soldTerms ?? catalogueTerms
  const creditsOrSessionsRemaining = terms.creditsOrSessions

  // Only an Unlimited Plan has a Home Location to extend, so only it can carry
  // an Add-On. The DB check backs this; refusing here names the mistake.
  if (kind !== 'unlimited' && input.crossLocationPaidSgd != null) {
    throw new BadRequestError('cross_location_requires_unlimited')
  }

  // Every purchase lands Dormant (§3): a null expiry, and the first booking it
  // pays for stamps the end date one length forward from THAT day. What is
  // frozen here is the length — the catalogue row is admin-editable, and
  // re-reading it at Activation would silently relengthen every package sold.
  const expiresAt: Date | null = null
  let durationMonths: number | null = null
  let validityDays: number | null = null

  const locationId = locationForPurchase(kind, input.locationId)
  // A grant decided now applies the rule against the roster as it stands now. A
  // sale already paid for keeps the pick checkout accepted (`alreadySold`): an
  // instructor archived or switched off since stays bound, as one archived after
  // the grant would, and the Admin rebinds or refunds it.
  const boundInstructorId = input.alreadySold
    ? (kind === 'pt' ? input.instructorId ?? null : null)
    : await resolveBoundInstructor(tenantId, kind, instructorBound, input.instructorId)

  if (kind === 'unlimited') {
    if (terms.durationMonths == null) throw new BadRequestError('unlimited_requires_duration_months')
    durationMonths = terms.durationMonths
  } else {
    if (terms.validityDays == null) throw new BadRequestError('package_requires_validity_days')
    validityDays = terms.validityDays
  }

  // One trial per member per Trial Type per Entity. Before the insert and under
  // the member's row lock, so it holds for every way a trial is granted and for
  // two of them racing (the webhook and the sync, two checkouts, a comp beside
  // a sale).
  if (isTrial) await assertNoTrialInEntity(tenantId, input.clientId, entityId, trialType)

  try {
    // In its own savepoint: this runs inside the caller's Tenant transaction,
    // and the unique violation the catch below turns into an answer would
    // otherwise abort that transaction — the read that follows fails, and the
    // request's commit turns the 409 back into a 500.
    const [row] = await db.transaction(tx => tx
      .insert(clientPackages)
      .values({
        tenantId,
        clientId: input.clientId,
        kind,
        isTrial,
        sourceClassPackageId,
        sourcePtPackageId,
        appliedPromotionId: input.appliedPromotionId ?? null,
        appliedPromoCodeId: input.appliedPromoCodeId ?? null,
        locationId,
        boundInstructorId,
        durationMonths,
        validityDays,
        crossLocationPaidSgd: input.crossLocationPaidSgd ?? null,
        creditsOrSessionsRemaining,
        expiresAt,
        active: computeActive({ kind, expiresAt, creditsOrSessionsRemaining }, now),
        amountPaidSgd: input.amountSgd,
        // Frozen List Price (§15) — the catalogue price at purchase, NOT NULL on
        // every row. A comp grant or a $0 trial records the real price against
        // zero paid so it reads as a 100% discount instead of vanishing.
        // Discount is always derived (list minus paid); nothing stores it.
        listPriceSgd: terms.listPriceSgd,
        purchaseId: input.purchaseId,
        complimentary: input.complimentary ?? false,
        purchasedAt: input.soldAt,
      })
      .returning({ id: clientPackages.id }))
    return { clientPackageId: row!.id, created: true }
  } catch (err: unknown) {
    // The pre-check above lost a race — the webhook and the confirmation page's
    // sync-session both grant one purchase, and concurrently both read "no row".
    // The index decides the winner; the loser reads the winner's row, which is
    // the same answer the pre-check would have given a moment later. Any unique
    // violation qualifies, not just the Purchase index: a priced trial racing
    // itself trips whichever of the two indexes Postgres checks first, and an
    // already-granted sale means the same thing either way. Ordered ahead of
    // the trial branch so that race answers "granted", not 409.
    if (input.purchaseId && isUniqueViolation(err)) {
      const existingId = await packageForPurchase(tenantId, input.purchaseId)
      if (existingId) return { clientPackageId: existingId, created: false }
    }
    throw err
  }
}

/** The package already granted for a Purchase, if any (§13 idempotency). */
export async function packageForPurchase(
  tenantId: string,
  purchaseId: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ id: clientPackages.id })
    .from(clientPackages)
    .where(
      and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.purchaseId, purchaseId)),
    )
    .limit(1)
  return row?.id
}

/**
 * A purchase a discount took to zero (§10): granted here rather than through
 * the payment provider, and confirmed like any other purchase (§13).
 *
 * It lives beside `purchaseFreeTrial` so that "a completed purchase confirms
 * itself" stays one rule in one place — a route deciding it for one path is how
 * the client and webhook paths drift apart.
 *
 * `salePurchaseId` is the settled Purchase its checkout opened beside it, whose
 * Receipt the confirmation carries.
 */
export async function grantFreePurchase(
  tenantId: string,
  salePurchaseId: string,
  input: GrantPackageInput,
): Promise<{ clientPackageId: string; created: boolean }> {
  const granted = await grantPackage(tenantId, input)
  // The slug comes off the granted kind, so a Promo Code that zeroes a trial
  // gets the trial email and one that zeroes a bundle does not.
  // Once the request's transaction has committed (`afterCommit`).
  if (granted.created) afterCommit(() => sendPackagePurchaseEmail(tenantId, granted.clientPackageId, salePurchaseId))
  return granted
}

/**
 * Free class-package trial — no Stripe, no payment intent. Reuses grantPackage
 * so the once-per-type-per-Entity rule holds here too. (A free PT trial takes
 * checkout's general zero-total path, which grants through the same function.)
 * `salePurchaseId`
 * is the settled Purchase its checkout opened, whose Receipt the confirmation
 * carries.
 */
export async function purchaseFreeTrial(
  tenantId: string,
  clientId: string,
  classPackageId: string,
  salePurchaseId: string,
  /** The Home Location an Unlimited trial lands on; refused for any other kind, as on every grant. */
  locationId: string | null = null,
): Promise<{ clientPackageId: string; created: boolean }> {
  const [pkg] = await db
    .select()
    .from(classPackages)
    .where(
      and(
        eq(classPackages.tenantId, tenantId),
        eq(classPackages.id, classPackageId),
        isNull(classPackages.deletedAt),
      ),
    )
    .limit(1)
  if (!pkg) throw new NotFoundError('class_package_not_found')
  if (pkg.status !== 'active') throw new BadRequestError('class_package_not_active')
  if (!pkg.isTrial) throw new BadRequestError('not_a_trial_package')

  const promos = await listActivePromotionsFor(tenantId, 'class_package', [pkg.id])
  const eff = bestPrice(pkg.priceSgd, promos[pkg.id] ?? [])
  const finalPrice = Number(eff.effectivePriceSgd)
  if (finalPrice > 0) {
    throw new BadRequestError('trial_is_not_free')
  }

  const granted = await grantPackage(tenantId, {
    clientId,
    purchaseId: null,
    amountSgd: '0.00',
    packageKind: 'class',
    packageId: pkg.id,
    appliedPromotionId: eff.appliedPromotionId,
    locationId,
  })

  // A free trial has no sale to be idempotent on, so it reaches here
  // once or not at all — the eligibility gate and the partial unique index see
  // to that. It sends unconditionally, once the request's transaction has
  // committed (`afterCommit`), and the helper cannot throw (§13).
  afterCommit(() => sendPackagePurchaseEmail(tenantId, granted.clientPackageId, salePurchaseId))
  return granted
}
