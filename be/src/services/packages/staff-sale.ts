/**
 * A **Staff Sale**: a catalogue package an admin adds from the member's page,
 * at the price they type and paid the way they say.
 *
 * It is a sale like any other: a Purchase, a Receipt emailed to the member, a
 * line in Finance, and a package granted by the same `grantPackage`. What
 * differs is who took the money. By card (the studio's own card machine), by
 * PayNow, in cash or by bank transfer, the studio did, so the payment is recorded as `manual`: nothing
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
import { and, eq, isNull } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { locations } from '../../db/schema/catalog'
import { auditLog } from '../../db/schema/ledger'
import { classPackages, ptPackages } from '../../db/schema/packages'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { sgdText, toCents, toSgd } from '../../shared/money'
import { linesTotalCents, saleLine } from '../billing/purchase-lines'
import { openPurchase, openSettledPurchase, purchaseById } from '../billing/purchases'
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

/** How it was paid, as the package's history says it: "Package added, paid in cash, S$180.00". */
const HOW_PAID: Record<Exclude<StaffSaleMethod, 'gift'>, string> = { card: 'by card', paynow: 'by PayNow', cash: 'in cash', bank_transfer: 'by bank transfer' }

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
  /** Who processed it: `customer`, or a staff id. Required of a new sale (`billing/sale-processor.ts`). */
  processedBy?: string | null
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
      if (!clientPackageId) throw requestAlreadyUsed()
      await assertSameRequest(
        tenantId,
        { table: 'client_packages', id: clientPackageId, action: 'package_added' },
        requested(input),
        { totalSgd: before.totalSgd, listedUnder: 'packages' },
      )
      return { clientPackageId }
    }

    const processor = await chosenProcessor(tenantId, input.processedBy)
    const pkg = await sellablePackage(tenantId, input)
    assertPurchasableLocation(pkg.kind, input.locationId)
    if (input.locationId) await assertLocation(tenantId, input.locationId)
    const instructorId = await resolveBoundInstructor(tenantId, pkg.kind, pkg.instructorBound, input.instructorId)
    const addOn = input.crossLocation
      ? await priceCrossLocationForNewPlan(tenantId, pkg.kind, pkg.terms.durationMonths, input.locationId)
      : null

    const { gift, priceCents, note } = staffPrice(input, pkg.terms.listPriceSgd)

    // Sold above the catalogue price, the price charged is the List Price: the
    // money off a sale is List Price minus paid everywhere, and never negative.
    const terms: SoldTerms = {
      ...pkg.terms,
      listPriceSgd: toSgd(Math.max(toCents(pkg.terms.listPriceSgd), priceCents)),
    }
    const lines = [
      saleLine({
        description: pkg.name,
        listPriceSgd: terms.listPriceSgd,
        reductions: [staffReduction(gift, toSgd(priceCents))],
      }),
    ]
    if (addOn) {
      lines.push(
        saleLine({
          description: 'Cross-Location Add-On',
          listPriceSgd: addOn.rateSgd,
          quantity: addOn.months,
          reductions: [gift ? staffReduction(gift, '0.00') : null],
        }),
      )
    }
    // The Add-On is priced here, at the rate as it stands now.
    const totalCents = linesTotalCents(lines)
    assertAgreedTotal(gift, totalCents, input.totalSgd, 'the plan or the Add-On’s price')

    const crossLocationSgd = addOn ? (gift ? '0.00' : addOn.priceSgd) : null
    const kind = input.packageKind === 'class' ? ('class_package' as const) : ('pt_package' as const)
    const sale = {
      id: input.requestId,
      tenantId,
      clientId: input.clientId,
      kind,
      lines,
      processor,
      metadata: {
        kind,
        package_id: input.packageId,
        client_id: input.clientId,
        item_name: receiptItem(lines),
        ...SOLD_BY_STAFF,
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

    const how = input.method === 'gift' ? ' as a gift' : `, paid ${HOW_PAID[input.method]}, ${sgdText(totalCents)}`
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
  priceSgd: askedPrice(input.priceSgd),
  method: input.method,
  note: input.note?.trim() ?? '',
  locationId: input.locationId ?? null,
  crossLocation: input.crossLocation ?? false,
  instructorId: input.instructorId ?? null,
  ...askedProcessor(input.processedBy),
})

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
