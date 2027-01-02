/**
 * Which Entity a Money Event is filed under — be/CONTEXT.md § Entity.
 *
 * Read LIVE from the current catalogue: a row carries no frozen copy, so a
 * package moved to another Entity re-files every sale it ever made. "No entity"
 * (null) is a bucket of its own, not a hole: a workshop, a merch order and a
 * manual entry are in no Entity, and neither is a sale whose package
 * names none or whose package is gone.
 *
 * Per Type:
 *   - package sale / its Add-On   → the source package's Entity (list.ts reads it
 *                                    off the join it already makes for the name)
 *   - Refund                      → the Entity of what its Purchase bought
 *                                    (`purchaseEntities` below)
 *   - corporate sale              → the corporate package's Entity (same lookup)
 *   - class pay                   → the class's Class Type's Entity
 *   - PT session pay              → the request's Class Type's Entity, else the
 *                                    paying package's (payroll/list.ts)
 *   - workshop, merch, manual     → none
 *
 * Finance has no corporate-session pay (neither corporate table has a pay
 * column), so a corporate package's Entity files its SALE and the sale's Refund
 * only.
 */
import { and, eq, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import { entities } from '../../db/schema/catalog'
import { clientPackages, classPackages, corporatePackages, ptPackages } from '../../db/schema/packages'
import { corporateRequests } from '../../db/schema/schedule'
import { purchases } from '../../db/schema/ledger'
import { heldPackageEntityId } from '../catalog/entities'

/**
 * The rows filed under none, where a filter would name an Entity, the way
 * `UNATTRIBUTED` sits beside a Location id. The portal stopped offering it in
 * January 2027; a tab open from before still sends it.
 */
export const NO_ENTITY = 'none'

/**
 * Every Entity of the studio by id, archived ones too: history still names them.
 * Read once for all the events, rather than joined into each query.
 */
export async function entityNames(tenantId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: entities.id, name: entities.name })
    .from(entities)
    .where(eq(entities.tenantId, tenantId))
  return new Map(rows.map(r => [r.id, r.name]))
}

/**
 * What a Purchase bought, as an Entity: the plan it granted, the corporate
 * package it paid for, or — for a standalone Cross-Location Add-On, which grants
 * nothing of its own — the plan its payment names.
 */
export interface PurchaseEntities {
  /** Null where the Purchase bought nothing an Entity files (a workshop, merch). */
  ofPurchase(purchaseId: string | null, planId?: string | null): string | null
}

export async function purchaseEntities(
  tenantId: string,
  purchaseIds: readonly string[],
  planIds: readonly string[],
): Promise<PurchaseEntities> {
  const wantedPurchases = [...new Set(purchaseIds)]
  const wantedPlans = [...new Set(planIds)]
  const byPurchase = new Map<string, string>()
  const byPlan = new Map<string, string>()

  // A plan is only ever asked for beside a Purchase: with none, there is nothing to file.
  if (wantedPurchases.length > 0) {
    // The plans: one is matched through its OWN Purchase, never only through a
    // payment's `client_package_id` — a standalone Add-On's payment points at a
    // plan whose own Purchase is a different sale (services/billing/refunds.ts).
    const plansRead = db
      .select({
        id: clientPackages.id,
        purchaseId: clientPackages.purchaseId,
        entityId: heldPackageEntityId,
      })
      .from(clientPackages)
      .leftJoin(
        classPackages,
        and(eq(classPackages.id, clientPackages.sourceClassPackageId), eq(classPackages.tenantId, tenantId)),
      )
      .leftJoin(ptPackages, and(eq(ptPackages.id, clientPackages.sourcePtPackageId), eq(ptPackages.tenantId, tenantId)))
      .where(
        and(
          eq(clientPackages.tenantId, tenantId),
          or(anyOf(clientPackages.purchaseId, wantedPurchases), anyOf(clientPackages.id, wantedPlans)),
        ),
      )

    // A corporate sale names its package itself, which outlives its member.
    const corporateRead = db
      .select({ purchaseId: purchases.id, entityId: corporatePackages.entityId })
      .from(purchases)
      .innerJoin(
        corporatePackages,
        and(eq(corporatePackages.id, purchases.corporatePackageId), eq(corporatePackages.tenantId, tenantId)),
      )
      .where(and(eq(purchases.tenantId, tenantId), anyOf(purchases.id, wantedPurchases)))

    // One restored from an archive that predates the column: the request names its Purchase ...
    const requestsRead = db
      .select({ purchaseId: corporateRequests.purchaseId, entityId: corporatePackages.entityId })
      .from(corporateRequests)
      .innerJoin(
        corporatePackages,
        and(eq(corporatePackages.id, corporateRequests.corporatePackageId), eq(corporatePackages.tenantId, tenantId)),
      )
      .where(and(eq(corporateRequests.tenantId, tenantId), anyOf(corporateRequests.purchaseId, wantedPurchases)))

    // ... or, on a request made before that link existed, only the Purchase's own
    // metadata does: checkout wrote the corporate package's id into it.
    const legacyRead = db
      .select({ purchaseId: purchases.id, entityId: corporatePackages.entityId })
      .from(purchases)
      .innerJoin(
        corporatePackages,
        and(
          sql`${corporatePackages.id}::text = ${purchases.metadata}->>'package_id'`,
          eq(corporatePackages.tenantId, tenantId),
        ),
      )
      .where(
        and(
          eq(purchases.tenantId, tenantId),
          eq(purchases.kind, 'corporate_package'),
          anyOf(purchases.id, wantedPurchases),
        ),
      )

    const [plans, corporate, requests, legacy] = await Promise.all([plansRead, corporateRead, requestsRead, legacyRead])
    for (const p of plans) if (p.entityId != null) byPlan.set(p.id, p.entityId)
    // The first to name one is believed: the plan, then the sale, then the request.
    for (const r of [...plans, ...corporate, ...requests, ...legacy]) {
      if (r.purchaseId != null && r.entityId != null && !byPurchase.has(r.purchaseId)) byPurchase.set(r.purchaseId, r.entityId)
    }
  }

  return {
    ofPurchase: (purchaseId, planId) =>
      (purchaseId != null ? byPurchase.get(purchaseId) : undefined) ?? (planId != null ? byPlan.get(planId) : undefined) ?? null,
  }
}
