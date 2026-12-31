import { and, asc, eq } from 'drizzle-orm'
import { db } from '../../db'
import { clientPackages, classPackages, promoCodes, ptPackages } from '../../db/schema/packages'
import { heldPackageEntityId } from '../catalog/entities'
import { locations } from '../../db/schema/catalog'
import { staffUsers } from '../../db/schema/identity'
import { purchases } from '../../db/schema/ledger'
import {
  familyOf,
  isActivated,
  isCurrentStanding,
  isDormant,
  packageStanding,
  type PackageStanding,
} from './validity'
import { withPackageHolds } from './ledger'
import { readCrossLocationRateSgd } from './purchase'
import { staffSaleTakenBackUnused } from './trial-standing'
import { now as clockNow } from '../../lib/clock'
import { publicObjectUrl } from '../../lib/r2'

export interface ClientEntitlements {
  /**
   * The client has held a trial of any type in ANY Entity. The trial rules are
   * per Entity and Trial Type (`trialStandingsByEntity`, which the member
   * Packages page reads); this is the studio-wide answer.
   */
  trialUsed: boolean
  /** True iff the client owns NO packages yet, in any Entity (see `trialUsed`). */
  trialEligible: boolean
  hasActiveUnlimited: boolean
  /**
   * Home Location of the member's first live Unlimited Plan — a running one
   * before a Dormant one (§8). Null when the client holds none. A member may
   * hold plans at several Locations (be/docs/adr/0010); `unlimitedPlans` lists
   * them all, and this names the one an Add-On is offered on.
   */
  unlimitedLocation: { id: string; name: string } | null
  /**
   * Every live Unlimited Plan, running ones first, each with the Location it is
   * homed at and whether an Add-On makes it Cover every Location. The schedule
   * reads it to tell whether any plan Covers a class — a commented mirror of
   * `covers()` in `selection.ts`, which stays the enforcement.
   */
  unlimitedPlans: { id: string; location: { id: string; name: string }; coversBoth: boolean; running: boolean }[]
  /**
   * The plan a **Cross-Location Add-On** would attach to — the same plan
   * `unlimitedLocation` names. Null when the client holds none. An Add-On belongs
   * to one plan, so the member surfaces need the plan's id to buy one (§5).
   */
  unlimitedPlanId: string | null
  /**
   * That plan already carries an Add-On, so it **Covers** both Locations. Derived
   * here and nowhere else — the schedule's coverage check is a commented mirror,
   * and `covers()` in `selection.ts` stays the enforcement.
   */
  unlimitedCoversBoth: boolean
  /** The Add-On rate as it stands right now, so the member surfaces can quote it (§5). */
  crossLocationRateSgd: string
  /**
   * True when the client holds a Dormant Unlimited Plan — bought, paid for, clock
   * not yet started. Derived HERE and nowhere else: neither frontend gets to test
   * "unlimited and no end date" for itself (§8).
   */
  dormant: boolean
  /**
   * A class-family package (Credit Bundle, Unlimited or trial) is Activated
   * right now — clock running, not yet ended. Several may be; this says only
   * whether any is. Derived HERE, from the same reading selection uses.
   */
  classFamilyRunning: boolean
  /** The same for the PT family: at least one PT package is running. */
  ptFamilyRunning: boolean
  hasActiveBundleCredits: boolean
  pt1on1Remaining: number
  pt2on1Remaining: number
}

/** A live Unlimited Plan as both member payloads carry it. */
export function serializeUnlimitedPlan(p: ClientEntitlements['unlimitedPlans'][number]) {
  return { id: p.id, location: p.location, covers_both: p.coversBoth, running: p.running }
}

/**
 * One round-trip summary used by the client catalog to decide whether to
 * surface trial-pass / disable bundle while unlimited is active / etc.
 *
 * "Active" means: not expired AND (for credit/pt) credits_or_sessions_remaining > 0.
 */
export async function getClientEntitlements(
  tenantId: string,
  clientId: string,
): Promise<ClientEntitlements> {
  const now = clockNow()

  const rows = await db
    .select({
      id: clientPackages.id,
      kind: clientPackages.kind,
      isTrial: clientPackages.isTrial,
      active: clientPackages.active,
      expiresAt: clientPackages.expiresAt,
      remaining: clientPackages.creditsOrSessionsRemaining,
      ptSessionType: ptPackages.sessionType,
      locationId: clientPackages.locationId,
      locationName: locations.name,
      crossLocationPaidSgd: clientPackages.crossLocationPaidSgd,
      addedByMistake: staffSaleTakenBackUnused('client_packages'),
    })
    .from(clientPackages)
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .leftJoin(locations, eq(locations.id, clientPackages.locationId))
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.clientId, clientId)))
    // Oldest first: the first live Unlimited Plan is the one an Add-On is offered on.
    .orderBy(asc(clientPackages.purchasedAt), asc(clientPackages.id))

  let trialUsed = false
  let hasActiveUnlimited = false
  let unlimitedLocation: ClientEntitlements['unlimitedLocation'] = null
  let unlimitedPlanId: string | null = null
  let unlimitedCoversBoth = false
  const unlimitedPlans: (ClientEntitlements['unlimitedPlans'][number] & { expiresAt: Date | null })[] = []
  let locationIsDormant = false
  let dormant = false
  let classFamilyRunning = false
  let ptFamilyRunning = false
  let hasActiveBundleCredits = false
  let pt1on1Remaining = 0
  let pt2on1Remaining = 0

  for (const r of rows) {
    // active is authoritative; the live expiry check covers cron lag.
    const consumable = r.active && (r.expiresAt === null || r.expiresAt > now)
    const balance = r.remaining ?? 0
    // Running: consumable AND its clock has started. An Unlimited Plan has no
    // balance to be spent; every other kind is over once it is.
    if (consumable && isActivated(r, now) && (r.kind === 'unlimited' || balance > 0)) {
      if (familyOf(r.kind) === 'pt') ptFamilyRunning = true
      else classFamilyRunning = true
    }
    // Any trial ever (active or expired) counts as used, but for one staff added by mistake.
    if (r.isTrial && !r.addedByMistake) trialUsed = true
    if (r.kind === 'unlimited') {
      if (consumable) {
        hasActiveUnlimited = true
        if (isDormant({ kind: 'unlimited', expiresAt: r.expiresAt })) dormant = true
        if (r.locationId && r.locationName) {
          unlimitedPlans.push({
            id: r.id,
            location: { id: r.locationId, name: r.locationName },
            coversBoth: r.crossLocationPaidSgd !== null,
            running: r.expiresAt !== null,
            expiresAt: r.expiresAt,
          })
        }
        // A running plan before a Dormant one: the plan an Add-On is offered on.
        if (r.locationId && r.locationName && (unlimitedLocation === null || locationIsDormant)) {
          unlimitedLocation = { id: r.locationId, name: r.locationName }
          unlimitedPlanId = r.id
          unlimitedCoversBoth = r.crossLocationPaidSgd !== null
          locationIsDormant = r.expiresAt === null
        }
      }
    } else if (r.kind === 'credit_bundle') {
      if (consumable && balance > 0) hasActiveBundleCredits = true
    } else if (r.kind === 'pt') {
      if (consumable && balance > 0) {
        if (r.ptSessionType === '2on1') pt2on1Remaining += balance
        else pt1on1Remaining += balance
      }
    }
  }

  // Eligible only when the client owns nothing yet (any package kind disqualifies).
  const trialEligible = rows.every(r => r.addedByMistake)

  return {
    trialUsed,
    trialEligible,
    hasActiveUnlimited,
    unlimitedLocation,
    unlimitedPlanId,
    unlimitedCoversBoth,
    unlimitedPlans: unlimitedPlans
      .sort(
        (a, b) =>
          Number(!a.running) - Number(!b.running) ||
          (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity),
      )
      .map(({ expiresAt: _expiresAt, ...p }) => p),
    crossLocationRateSgd: await readCrossLocationRateSgd(tenantId),
    dormant,
    classFamilyRunning,
    ptFamilyRunning,
    hasActiveBundleCredits,
    pt1on1Remaining,
    pt2on1Remaining,
  }
}

export interface ClientPackageWithSource {
  id: string
  kind: 'credit_bundle' | 'unlimited' | 'pt'
  /** Sold as a trial (be/CONTEXT.md § Trial), whatever its kind. */
  isTrial: boolean
  sourcePackageId: string | null
  packageName: string
  creditsOrSessionsRemaining: number | null
  /** Original allotment from the source package (credits / num_sessions); null for unlimited. */
  creditsOrSessionsTotal: number | null
  expiresAt: Date | null
  purchasedAt: Date
  amountPaidSgd: string
  /** Catalogue price frozen at purchase (§15). Money off is derived: list minus paid. */
  listPriceSgd: string
  active: boolean
  /**
   * Backend-derived (§8) — a null expiry means Dormant and the frontends never
   * test for it. Every kind starts Dormant and Activates on its first booking.
   */
  dormant: boolean
  /** Home Location of an Unlimited Plan (§1); null for every other kind. */
  location: { id: string; name: string } | null
  /** Frozen Duration in calendar months for an Unlimited Plan; null otherwise. */
  durationMonths: number | null
  /** Frozen validity in days for every kind but Unlimited; what Activation counts forward. */
  validityDays: number | null
  /** What the member paid for the Cross-Location Add-On (§5); null means Home Location only. */
  crossLocationPaidSgd: string | null
  /** '1on1' | '2on1' for PT packages; null otherwise. */
  sessionType: '1on1' | '2on1' | null
  /**
   * The Entity of the catalogue package this one was bought from (be/CONTEXT.md
   * § Entity). Null when it has no source, or its source has no Entity yet.
   */
  entityId: string | null
  /**
   * The **Bound Instructor** this PT package's sessions are with; null
   * on an open package and on every other kind. Named here rather than left as
   * a bare id, because every surface that shows a binding shows the person.
   */
  boundInstructor: { id: string; name: string; photo_url: string | null } | null
  /** The Promo Code the member typed at purchase, as text; null if none (§11). */
  promoCode: string | null
  /**
   * A **Complimentary Package** — given by an admin, never bought. Read
   * from the row rather than worked out from "paid 0", which a $0 catalogue
   * item and a fully discounted sale also are.
   */
  complimentary: boolean
  /** Where it stands — running, dormant, expired, used up or ended (`packageStanding`). */
  standing: PackageStanding
  /** Its Purchase was Refunded (be/CONTEXT.md § Void). */
  voided: boolean
  /** Staff pressed Refund on its Purchase and it has not finished: it pays for nothing new. */
  refundInProgress: boolean
  /** The member's bank is disputing its payment: it pays for nothing new until that is decided. */
  paymentDisputed: boolean
  /**
   * A Purchase paid for it through the payment provider. False for a comp, a
   * $0 trial pass and a package brought over from another system — none of
   * which has an online payment behind it — so a surface can say "paid outside
   * this app" rather than dressing an imported figure up as a discount.
   */
  paidOnline: boolean
}

/**
 * A wallet split the way the portal's customer page shows it: what the member
 * can still use (running first, then waiting, soonest-ending first) and what is
 * behind them (most recently bought first). `isCurrentStanding` is the fold.
 */
export function splitWallet(pkgs: ClientPackageWithSource[]): {
  current: ClientPackageWithSource[]
  past: ClientPackageWithSource[]
} {
  const current = pkgs
    .filter(p => isCurrentStanding(p.standing))
    .sort(
      (a, b) =>
        Number(a.standing === 'dormant') - Number(b.standing === 'dormant') ||
        (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) ||
        b.purchasedAt.getTime() - a.purchasedAt.getTime(),
    )
  const past = pkgs
    .filter(p => !isCurrentStanding(p.standing))
    .sort((a, b) => b.purchasedAt.getTime() - a.purchasedAt.getTime())
  return { current, past }
}

/**
 * Returns the client's package wallet, joined with the source package name so
 * the client app can render it without an extra round-trip.
 */
export async function listClientPackages(
  tenantId: string,
  clientId: string,
  onlyActive = false,
): Promise<ClientPackageWithSource[]> {
  const baseConds = [
    eq(clientPackages.tenantId, tenantId),
    eq(clientPackages.clientId, clientId),
  ]
  if (onlyActive) baseConds.push(eq(clientPackages.active, true))

  const rows = await db
    .select({
      id: clientPackages.id,
      kind: clientPackages.kind,
      isTrial: clientPackages.isTrial,
      sourceClassPackageId: clientPackages.sourceClassPackageId,
      sourcePtPackageId: clientPackages.sourcePtPackageId,
      creditsOrSessionsRemaining: clientPackages.creditsOrSessionsRemaining,
      expiresAt: clientPackages.expiresAt,
      purchasedAt: clientPackages.purchasedAt,
      amountPaidSgd: clientPackages.amountPaidSgd,
      listPriceSgd: clientPackages.listPriceSgd,
      durationMonths: clientPackages.durationMonths,
      validityDays: clientPackages.validityDays,
      crossLocationPaidSgd: clientPackages.crossLocationPaidSgd,
      locationId: clientPackages.locationId,
      locationName: locations.name,
      boundInstructorId: clientPackages.boundInstructorId,
      boundInstructorName: staffUsers.name,
      boundInstructorPhotoKey: staffUsers.photoR2Key,
      classPackageName: classPackages.name,
      ptPackageName: ptPackages.name,
      classPackageCredits: classPackages.credits,
      ptPackageSessions: ptPackages.numSessions,
      active: clientPackages.active,
      ptSessionType: ptPackages.sessionType,
      entityId: heldPackageEntityId,
      promoCode: promoCodes.code,
      complimentary: clientPackages.complimentary,
      purchaseId: clientPackages.purchaseId,
      purchaseStatus: purchases.status,
      sourceSaleId: purchases.sourceSaleId,
    })
    .from(clientPackages)
    .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .leftJoin(locations, eq(locations.id, clientPackages.locationId))
    // Left, and never filtered on the instructor's status: a package bound to
    // someone who has since been archived stays bound and says so.
    .leftJoin(staffUsers, eq(staffUsers.id, clientPackages.boundInstructorId))
    .leftJoin(promoCodes, eq(promoCodes.id, clientPackages.appliedPromoCodeId))
    .leftJoin(purchases, eq(purchases.id, clientPackages.purchaseId))
    .where(and(...baseConds))
    // Oldest first, said out loud: without it the order is whichever index
    // Postgres happened to read by, and a wallet's cards could swap places.
    .orderBy(asc(clientPackages.purchasedAt), asc(clientPackages.id))

  return (await withPackageHolds(db, tenantId, rows)).map(r => ({
    id: r.id,
    kind: r.kind as ClientPackageWithSource['kind'],
    isTrial: r.isTrial,
    sourcePackageId: r.sourceClassPackageId ?? r.sourcePtPackageId,
    packageName: r.classPackageName ?? r.ptPackageName ?? 'Package',
    creditsOrSessionsRemaining: r.creditsOrSessionsRemaining,
    creditsOrSessionsTotal: r.classPackageCredits ?? r.ptPackageSessions ?? null,
    expiresAt: r.expiresAt,
    purchasedAt: r.purchasedAt,
    amountPaidSgd: r.amountPaidSgd,
    listPriceSgd: r.listPriceSgd,
    active: r.active,
    dormant: isDormant({ kind: r.kind as ClientPackageWithSource['kind'], expiresAt: r.expiresAt }),
    location: r.locationId && r.locationName ? { id: r.locationId, name: r.locationName } : null,
    durationMonths: r.durationMonths,
    validityDays: r.validityDays,
    crossLocationPaidSgd: r.crossLocationPaidSgd,
    sessionType: (r.ptSessionType ?? null) as '1on1' | '2on1' | null,
    entityId: r.entityId ?? null,
    boundInstructor: r.boundInstructorId
      ? {
          id: r.boundInstructorId,
          name: r.boundInstructorName || 'Instructor',
          photo_url: publicObjectUrl(r.boundInstructorPhotoKey),
        }
      : null,
    promoCode: r.promoCode ?? null,
    complimentary: r.complimentary,
    standing: packageStanding({
      kind: r.kind as ClientPackageWithSource['kind'],
      expiresAt: r.expiresAt,
      creditsOrSessionsRemaining: r.creditsOrSessionsRemaining,
      active: r.active,
    }),
    // An imported Purchase names its old sale, and no payment here stands behind it.
    paidOnline: r.purchaseId !== null && r.sourceSaleId === null,
    voided: r.purchaseStatus === 'refunded',
    refundInProgress: r.refundInProgress,
    paymentDisputed: r.paymentDisputed,
  }))
}
