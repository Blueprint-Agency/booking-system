/**
 * Which Location a Refund belongs to: the one the sale it reverses sits under.
 * A Refund records none of its own, so without this a Location's figures kept
 * the sale and lost its return, and Net read too high by the whole amount.
 *
 * Read from the same columns the sale's own row reads (list.ts), so the two can
 * never sit under different Locations:
 *   - a plan, and an Add-On bought with it → the plan's Home Location
 *   - an Add-On bought on its own          → the plan its payment names
 *   - a workshop ticket                    → the workshop's Location, off the
 *     booking or, once its member is deleted, off the ticket kept on the Purchase
 *   - everything else                      → none, as its sale has none
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { bookings } from '../../db/schema/bookings'
import { locations } from '../../db/schema/catalog'
import { purchases } from '../../db/schema/ledger'
import { clientPackages } from '../../db/schema/packages'
import { workshops } from '../../db/schema/schedule'

export interface SaleLocation {
  locationId: string | null
  locationName: string | null
}

const NOWHERE: SaleLocation = { locationId: null, locationName: null }

/** The Refunds to place: each one's Purchase, and the plan its payment names, if any. */
export async function saleLocations(
  tenantId: string,
  refunds: readonly { purchaseId: string; planId: string | null }[],
): Promise<(purchaseId: string, planId?: string | null) => SaleLocation> {
  if (refunds.length === 0) return () => NOWHERE
  const purchaseIds = [...new Set(refunds.map(r => r.purchaseId))]
  const planIds = [...new Set(refunds.flatMap(r => (r.planId ? [r.planId] : [])))]

  const byPurchase = new Map<string, SaleLocation>()
  const byPlan = new Map<string, SaleLocation>()

  const plans = await db
    .select({
      id: clientPackages.id,
      purchaseId: clientPackages.purchaseId,
      locationId: locations.id,
      locationName: locations.name,
    })
    .from(clientPackages)
    .innerJoin(locations, eq(locations.id, clientPackages.locationId))
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        or(
          inArray(clientPackages.purchaseId, purchaseIds),
          planIds.length > 0 ? inArray(clientPackages.id, planIds) : undefined,
        ),
      ),
    )
  for (const { id, purchaseId, ...location } of plans) {
    byPlan.set(id, location)
    if (purchaseId != null) byPurchase.set(purchaseId, location)
  }

  const tickets = await db
    .select({ purchaseId: bookings.purchaseId, locationId: locations.id, locationName: locations.name })
    .from(bookings)
    .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
    .innerJoin(locations, eq(locations.id, workshops.locationId))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.kind, 'workshop'), inArray(bookings.purchaseId, purchaseIds)))
  const keptTickets = await db
    .select({ purchaseId: purchases.id, locationId: locations.id, locationName: locations.name })
    .from(purchases)
    .innerJoin(
      workshops,
      and(
        eq(workshops.tenantId, tenantId),
        sql`${workshops.id}::text = ${purchases.metadata}->'workshop_ticket'->>'workshop_id'`,
      ),
    )
    .innerJoin(locations, eq(locations.id, workshops.locationId))
    .where(and(eq(purchases.tenantId, tenantId), inArray(purchases.id, purchaseIds)))
  for (const { purchaseId, ...location } of [...tickets, ...keptTickets]) {
    if (purchaseId != null) byPurchase.set(purchaseId, location)
  }

  // The Purchase answers first: a plan's payment may name the plan too, but a
  // standalone Add-On's names a plan that another Purchase bought.
  return (purchaseId, planId) => byPurchase.get(purchaseId) ?? (planId ? byPlan.get(planId) : undefined) ?? NOWHERE
}
