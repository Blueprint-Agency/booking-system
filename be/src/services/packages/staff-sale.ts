/**
 * A **Staff Sale**: a catalogue package an admin adds from the member's page,
 * at the price they type and paid the way they say.
 *
 * It is a sale like any other: a Purchase, a Receipt emailed to the member, a
 * line in Finance, and a package granted by the same `grantPackage`. What
 * differs is who took the money. By card (the studio's own card machine) or by
 * PayNow, the studio did, so the payment is recorded as `manual`: nothing
 * charges it through the provider, and a Refund is given back by hand.
 *
 * A **gift** is a sale at S$0, and a sale at S$0 is a gift. It carries the
 * `complimentary` marker, which keeps it out of Gross and out of the trial
 * funnel's conversions. Taking one back is the same Refund button.
 *
 * Every rule a member's own purchase obeys is asked first, except whether they
 * are new to a trial's type: staff may sell a trial to somebody who has held
 * other packages, never a second trial.
 */
import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNull } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { locations } from '../../db/schema/catalog'
import { clients } from '../../db/schema/identity'
import { auditLog } from '../../db/schema/ledger'
import { classPackages, ptPackages } from '../../db/schema/packages'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { sgdText, toCents, toSgd } from '../../shared/money'
import { linesTotalCents, saleLine, type LineReduction } from '../billing/purchase-lines'
import { openPurchase, openSettledPurchase, purchaseById } from '../billing/purchases'
import { deliverStaffSale } from '../billing/webhook-handler'
import { sendPackagePurchaseEmail } from '../notifications/send-purchase-email'
import { receiptItem } from '../receipts/snapshot'
import { recordAdjustment } from './ledger'
import {
  assertPurchasableLocation,
  grantPackage,
  packageForPurchase,
  priceCrossLocationForNewPlan,
  resolveBoundInstructor,
} from './purchase'
import { classPackageTerms, ptPackageTerms, soldTermsMetadata, type SoldTerms } from './sold-terms'
import type { PackageKind } from './validity'

export const STAFF_SALE_METHODS = ['card', 'paynow', 'gift'] as const
export type StaffSaleMethod = (typeof STAFF_SALE_METHODS)[number]

const METHOD_NAME: Record<Exclude<StaffSaleMethod, 'gift'>, string> = { card: 'card', paynow: 'PayNow' }

export interface StaffSaleInput {
  /**
   * Made by the form when it opens, and the Purchase's id: pressing Add twice,
   * or again after a reply that never arrived, is one sale.
   */
  requestId: string
  clientId: string
  packageKind: 'class' | 'pt'
  packageId: string
  /** What the package is sold at. The Add-On is charged on top, at the studio's rate. */
  priceSgd: string
  method: StaffSaleMethod
  /** What the form showed for the whole sale, Add-On included: the money the studio took. */
  totalSgd: string
  /** Required for a gift and for any price that is not the catalogue's: the only record of why. */
  note?: string | null
  /** Home Location for an Unlimited Plan; refused on every other kind. */
  locationId?: string | null
  /** Sell the Cross-Location Add-On with an Unlimited Plan; free with a gift. */
  crossLocation?: boolean
  /** The Bound Instructor for an Instructor-Bound PT package. */
  instructorId?: string | null
  actedByStaffId: string
}

/** Add a package to a member's account as a sale. All of it is recorded, or none. */
export function addPackageByStaff(tenantId: string, input: StaffSaleInput): Promise<{ clientPackageId: string }> {
  return db.transaction(async () => {
    await holdMember(tenantId, input.clientId)

    // Under the member's row, so a second press waits for the first and reads it.
    const before = await purchaseById(tenantId, input.requestId)
    if (before) {
      const clientPackageId =
        before.clientId === input.clientId ? await packageForPurchase(tenantId, before.id) : undefined
      if (!clientPackageId) throw new ConflictError('conflict')
      await assertSameRequest(tenantId, clientPackageId, input, before.totalSgd)
      return { clientPackageId }
    }

    const pkg = await sellablePackage(tenantId, input)
    assertPurchasableLocation(pkg.kind, input.locationId)
    if (input.locationId) await assertLocation(tenantId, input.locationId)
    const instructorId = await resolveBoundInstructor(tenantId, pkg.kind, pkg.instructorBound, input.instructorId)
    const addOn = input.crossLocation
      ? await priceCrossLocationForNewPlan(tenantId, pkg.kind, pkg.terms.durationMonths, input.locationId)
      : null

    const gift = input.method === 'gift'
    const catalogueCents = toCents(pkg.terms.listPriceSgd)
    const priceCents = toCents(input.priceSgd)
    const note = input.note?.trim() ?? ''
    if (gift && priceCents !== 0) {
      throw new BadRequestError('invalid_price', { message: 'A gift is free, so its price must be S$0.' })
    }
    if (!note && (gift || priceCents !== catalogueCents)) {
      throw new BadRequestError('reason_required', {
        message: 'Add a note saying why this is a gift or why the price is different.',
      })
    }

    // Sold above the catalogue price, the price charged is the List Price: the
    // money off a sale is List Price minus paid everywhere, and never negative.
    const terms: SoldTerms = { ...pkg.terms, listPriceSgd: toSgd(Math.max(catalogueCents, priceCents)) }
    const reduction = (priceSgd: string): LineReduction => ({
      source: 'staff',
      id: null,
      label: gift ? 'Gift' : 'Discount',
      priceSgd,
    })
    const lines = [
      saleLine({
        description: pkg.name,
        listPriceSgd: terms.listPriceSgd,
        reductions: [reduction(toSgd(priceCents))],
      }),
    ]
    if (addOn) {
      lines.push(
        saleLine({
          description: 'Cross-Location Add-On',
          listPriceSgd: addOn.rateSgd,
          quantity: addOn.months,
          reductions: [gift ? reduction('0.00') : null],
        }),
      )
    }
    const totalCents = linesTotalCents(lines)
    if (!gift && totalCents === 0) {
      throw new BadRequestError('invalid_price', { message: 'Nothing is being paid, so choose Gift as the payment method.' })
    }

    // The Add-On is priced here, at the rate as it stands now. Staff have already
    // taken what the form showed, so any other total would record money nobody has.
    if (totalCents !== toCents(input.totalSgd)) {
      throw new ConflictError('conflict', {
        message: `This now comes to ${sgdText(totalCents)}, not ${sgdText(toCents(input.totalSgd))}, because the plan or the Add-On’s price has changed. Close this form and open it again.`,
      })
    }

    const crossLocationSgd = addOn ? (gift ? '0.00' : addOn.priceSgd) : null
    const kind = input.packageKind === 'class' ? ('class_package' as const) : ('pt_package' as const)
    const sale = {
      id: input.requestId,
      tenantId,
      clientId: input.clientId,
      kind,
      lines,
      metadata: {
        kind,
        package_id: input.packageId,
        client_id: input.clientId,
        item_name: receiptItem(lines),
        // What tells a Staff Sale from a member's own checkout (`trial-standing.ts`).
        sold_by: 'staff',
        ...soldTermsMetadata(terms),
        location_id: input.locationId ?? '',
        instructor_id: instructorId ?? '',
        amount_sgd: toSgd(priceCents),
        cross_location_sgd: crossLocationSgd ?? '',
      },
    }

    let clientPackageId: string | undefined
    if (input.method === 'gift') {
      const purchase = await openSettledPurchase(sale)
      const granted = await grantPackage(tenantId, {
        clientId: input.clientId,
        purchaseId: purchase.id,
        amountSgd: '0.00',
        packageKind: input.packageKind,
        packageId: input.packageId,
        locationId: input.locationId,
        instructorId,
        crossLocationPaidSgd: crossLocationSgd,
        complimentary: true,
      })
      clientPackageId = granted.clientPackageId
      afterCommit(() => sendPackagePurchaseEmail(tenantId, granted.clientPackageId))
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
      clientPackageId = await packageForPurchase(tenantId, purchase.id)
    }
    // Invariant: the one payment is the whole price, so the sale settled and granted.
    if (!clientPackageId) throw new Error(`staff sale ${sale.id} was recorded but granted no package`)

    const how = input.method === 'gift' ? ' as a gift' : `, paid by ${METHOD_NAME[input.method]}, ${sgdText(totalCents)}`
    await recordAdjustment(db, {
      tenantId,
      clientId: input.clientId,
      clientPackageId,
      // No credit moved: the package arrived with its balance.
      delta: 0,
      reason: `Package added${how}${note ? `: ${note}` : ''}`,
      actedByStaffId: input.actedByStaffId,
    })
    await db.insert(auditLog).values({
      tenantId,
      actorStaffId: input.actedByStaffId,
      actorType: 'staff',
      action: 'package_added',
      targetTable: 'client_packages',
      targetId: clientPackageId,
      payload: {
        ...requested(input),
        clientId: input.clientId,
        purchaseId: sale.id,
        catalogueSgd: pkg.terms.listPriceSgd,
        totalSgd: toSgd(totalCents),
      },
    })
    return { clientPackageId }
  })
}

/** What staff asked for, as the audit log keeps it. */
const requested = (input: StaffSaleInput) => ({
  packageKind: input.packageKind,
  packageId: input.packageId,
  priceSgd: toSgd(toCents(input.priceSgd)),
  method: input.method,
  note: input.note?.trim() ?? '',
  locationId: input.locationId ?? null,
  crossLocation: input.crossLocation ?? false,
  instructorId: input.instructorId ?? null,
})

/**
 * A request already answered gets the same answer only when it asks for the
 * same thing. The form can be changed after a reply that never arrived, and
 * "added" would then be said of a price or a package that was not.
 */
async function assertSameRequest(
  tenantId: string,
  clientPackageId: string,
  input: StaffSaleInput,
  soldAtSgd: string,
): Promise<void> {
  const [entry] = await db
    .select({ payload: auditLog.payload })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tenantId, tenantId),
        eq(auditLog.targetTable, 'client_packages'),
        eq(auditLog.targetId, clientPackageId),
        eq(auditLog.action, 'package_added'),
      ),
    )
    .limit(1)
  // Invariant: the sale and this entry commit together.
  if (!entry) throw new Error(`staff sale of ${clientPackageId} has no audit entry`)
  const first = entry.payload as Record<string, unknown>
  const again = requested(input)
  if (isDeepStrictEqual(Object.fromEntries(Object.keys(again).map(key => [key, first[key]])), again)) return
  throw new ConflictError('conflict', {
    message: `This was already added, at ${sgdText(toCents(soldAtSgd))}, before your last change. Close this form and check the customer’s packages.`,
  })
}

/**
 * The member must be this studio's, and not blocked: a package sold to somebody
 * who cannot sign in is one nobody can spend. Held for the whole sale, with the
 * lock the trial rule takes (`assertNoTrialInEntity`).
 */
async function holdMember(tenantId: string, clientId: string): Promise<void> {
  const [member] = await db
    .select({ deletedAt: clients.deletedAt })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, clientId)))
    .for('no key update')
  if (!member) throw new NotFoundError('client_not_found')
  if (member.deletedAt) throw new ConflictError('client_blocked')
}

async function assertLocation(tenantId: string, locationId: string): Promise<void> {
  const [row] = await db
    .select({ id: locations.id })
    .from(locations)
    .where(
      and(
        eq(locations.tenantId, tenantId),
        eq(locations.id, locationId),
        isNull(locations.archivedAt),
        isNull(locations.deletedAt),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError('location_not_found')
}

interface SellablePackage {
  name: string
  kind: PackageKind
  terms: SoldTerms
  instructorBound: boolean
}

/** The catalogue package, as long as the studio sells it now. */
async function sellablePackage(
  tenantId: string,
  { packageKind, packageId }: Pick<StaffSaleInput, 'packageKind' | 'packageId'>,
): Promise<SellablePackage> {
  if (packageKind === 'class') {
    const [row] = await db
      .select()
      .from(classPackages)
      .where(
        and(eq(classPackages.tenantId, tenantId), eq(classPackages.id, packageId), isNull(classPackages.deletedAt)),
      )
      .limit(1)
    if (!row) throw new NotFoundError('class_package_not_found')
    if (row.status !== 'active') throw new BadRequestError('class_package_not_active')
    return { name: row.name, kind: row.kind, terms: classPackageTerms(row), instructorBound: false }
  }
  const [row] = await db
    .select()
    .from(ptPackages)
    .where(and(eq(ptPackages.tenantId, tenantId), eq(ptPackages.id, packageId), isNull(ptPackages.deletedAt)))
    .limit(1)
  if (!row) throw new NotFoundError('pt_package_not_found')
  if (row.status !== 'active') throw new BadRequestError('pt_package_not_active')
  return { name: row.name, kind: 'pt', terms: ptPackageTerms(row), instructorBound: row.instructorBound }
}
