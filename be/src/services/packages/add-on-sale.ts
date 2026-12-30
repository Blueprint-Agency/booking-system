/**
 * What a plan's Cross-Location Add-On was sold as, apart from what the plan
 * covers now.
 *
 * `client_packages.cross_location_paid_sgd` says whether the plan has an Add-On.
 * What it was sold for is one of two records: with the plan, that same column
 * until the Add-On comes off and `sold_add_on_sgd` after; or on a Purchase of
 * its own, bought by the member or recorded by staff.
 */
import { and, desc, eq, ne, or, sql } from 'drizzle-orm'
import { purchases, stripePayments } from '../../db/schema/ledger'
import { clientPackages } from '../../db/schema/packages'
import { toCents, toSgd } from '../../shared/money'
import type { ClientPackageRow } from './adjust'
import type { Tx } from './ledger'

/**
 * How the adjustments that attached or removed an Add-On start. Finance and the
 * Refund find them by it, so rows already written fix the wording.
 */
export const ADD_ON_ATTACHED_REASON = 'Cross-Location Add-On added at '
export const ADD_ON_REMOVED_REASON = 'Cross-Location Add-On removed: '

/** The Add-On's own Purchases, by the payment that names the plan. */
const ownSales = (tenantId: string, planId: string) =>
  and(
    eq(purchases.tenantId, tenantId),
    eq(purchases.kind, 'cross_location_add_on'),
    sql`${purchases.id} in (
      select ${stripePayments.purchaseId} from ${stripePayments}
      where ${stripePayments.tenantId} = ${tenantId} and ${stripePayments.clientPackageId} = ${planId}
    )`,
  )

/**
 * Hold the Add-Ons sold for these plans, before the plans themselves: a Refund
 * of one holds its Purchase and then takes it off the plan, so an edit that held
 * the plan first and wrote the sale after could deadlock with it.
 */
export async function holdAddOnSales(tx: Tx, tenantId: string, planIds: readonly string[]): Promise<void> {
  await tx
    .select({ id: purchases.id })
    .from(purchases)
    .where(or(...planIds.map(planId => ownSales(tenantId, planId))))
    .orderBy(purchases.id)
    .for('update')
}

/**
 * Before the plan's column changes, write down what it said about the sale: on
 * the Add-On's own Purchase where it has one (the latest still paid for), else
 * on the plan, once, as what was sold with it.
 */
export async function keepAddOnSale(tx: Tx, plan: ClientPackageRow, amountSgd: string | null): Promise<void> {
  if (plan.crossLocationPaidSgd === null) return
  const tenantId = plan.tenantId!
  const sales = await tx
    .select({ id: purchases.id, status: purchases.status })
    .from(purchases)
    .where(ownSales(tenantId, plan.id))
    .orderBy(desc(sql`coalesce(${purchases.settledAt}, ${purchases.createdAt})`))

  if (sales.length === 0) {
    // Corrected while it is on the plan, the column goes on saying it.
    if (amountSgd !== null || plan.soldAddOnSgd !== null) return
    await tx
      .update(clientPackages)
      .set({ soldAddOnSgd: plan.crossLocationPaidSgd })
      .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, plan.id)))
    return
  }

  const current = sales.find(s => s.status === 'paid')
  // At zero the plan's Add-On is one given free, and no sale's.
  if (!current || toCents(plan.crossLocationPaidSgd) === 0) return
  const corrected = toSgd(toCents(amountSgd ?? plan.crossLocationPaidSgd))
  await tx
    .update(purchases)
    .set({ correctedSgd: corrected })
    .where(
      and(
        eq(purchases.tenantId, tenantId),
        eq(purchases.id, current.id),
        ne(sql`coalesce(${purchases.correctedSgd}, ${purchases.totalSgd})`, corrected),
      ),
    )
}

/**
 * Before a plan's Home Location moves, write down where it and the Add-Ons sold
 * for it were sold. The first move is the one that says it.
 */
export async function keepSaleLocations(tx: Tx, tenantId: string, planId: string, soldAt: string | null): Promise<void> {
  await tx
    .update(clientPackages)
    .set({ soldLocationId: soldAt })
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, planId), sql`${clientPackages.soldLocationId} is null`))
  await tx
    .update(purchases)
    .set({ soldLocationId: soldAt })
    .where(and(ownSales(tenantId, planId), sql`${purchases.soldLocationId} is null`))
}
