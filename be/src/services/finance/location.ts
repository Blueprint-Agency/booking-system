/**
 * Which Location a Refund belongs to: the one the sale it reverses sits under.
 * A Refund records none of its own, so without this a Location's figures kept
 * the sale and lost its return, and Net read too high by the whole amount.
 *
 * Read from the same columns the sale's own row reads (list.ts), so the two can
 * never sit under different Locations:
 *   - a plan, and an Add-On bought with it → the Home Location it was sold with
 *   - an Add-On sold on its own            → the plan's Home Location that day
 *   - a workshop ticket                    → the workshop's Location, off the
 *     booking or, once its member is deleted, off the ticket kept on the Purchase
 *   - everything else                      → none, as its sale has none
 */
import { and, eq, isNotNull, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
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

/** Where a plan was sold: its Home Location, or the one it had before staff first moved it. */
export const planSoldAt = sql<string | null>`coalesce(${clientPackages.soldLocationId}, ${clientPackages.locationId})`

/** Every Location of the studio by id, archived and deleted ones too: history still names them. */
export async function locationNames(tenantId: string): Promise<Map<string, string>> {
  const rows = await db.select({ id: locations.id, name: locations.name }).from(locations).where(eq(locations.tenantId, tenantId))
  return new Map(rows.map(r => [r.id, r.name]))
}

/** The Refunds to place: each one's Purchase, and the plan its payment names, if any. */
export async function saleLocations(
  tenantId: string,
  refunds: readonly { purchaseId: string; planId: string | null }[],
  names: ReadonlyMap<string, string>,
): Promise<(purchaseId: string, planId?: string | null) => SaleLocation> {
  if (refunds.length === 0) return () => NOWHERE
  const purchaseIds = [...new Set(refunds.map(r => r.purchaseId))]
  const planIds = [...new Set(refunds.flatMap(r => (r.planId ? [r.planId] : [])))]

  const byPurchase = new Map<string, SaleLocation>()
  const byPlan = new Map<string, SaleLocation>()

  const at = (id: string | null): SaleLocation => (id == null ? NOWHERE : { locationId: id, locationName: names.get(id) ?? null })
  const plansRead = db
    .select({
      id: clientPackages.id,
      purchaseId: clientPackages.purchaseId,
      soldAt: planSoldAt,
      nowAt: clientPackages.locationId,
    })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        or(anyOf(clientPackages.purchaseId, purchaseIds), anyOf(clientPackages.id, planIds)),
      ),
    )
  const movedAddOnsRead = db
    .select({ purchaseId: purchases.id, soldAt: purchases.soldLocationId })
    .from(purchases)
    .where(and(eq(purchases.tenantId, tenantId), anyOf(purchases.id, purchaseIds), isNotNull(purchases.soldLocationId)))

  const ticketsRead = db
    .select({ purchaseId: bookings.purchaseId, locationId: locations.id, locationName: locations.name })
    .from(bookings)
    .innerJoin(workshops, eq(workshops.id, bookings.workshopId))
    .innerJoin(locations, eq(locations.id, workshops.locationId))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.kind, 'workshop'), anyOf(bookings.purchaseId, purchaseIds)))
  const keptTicketsRead = db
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
    .where(and(eq(purchases.tenantId, tenantId), anyOf(purchases.id, purchaseIds)))

  // Each below overrides the one before it.
  const [plans, movedAddOns, tickets, keptTickets] = await Promise.all([plansRead, movedAddOnsRead, ticketsRead, keptTicketsRead])
  for (const p of plans) {
    // An Add-On sold for the plan and not moved since was sold where the plan is now.
    byPlan.set(p.id, at(p.nowAt))
    if (p.purchaseId != null) byPurchase.set(p.purchaseId, at(p.soldAt))
  }
  for (const a of movedAddOns) byPurchase.set(a.purchaseId, at(a.soldAt))
  for (const { purchaseId, ...location } of [...tickets, ...keptTickets]) {
    if (purchaseId != null) byPurchase.set(purchaseId, location)
  }

  // The Purchase answers first: a plan's payment may name the plan too, but a
  // standalone Add-On's names a plan that another Purchase bought.
  return (purchaseId, planId) => byPurchase.get(purchaseId) ?? (planId ? byPlan.get(planId) : undefined) ?? NOWHERE
}
