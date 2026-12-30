/**
 * What a Purchase bought, by name: what a Refund says it returned, and a
 * corporate sale's Variant.
 *
 * The name its own sale row goes by where there is one, so the two read alike:
 * the catalogue's, or the workshop's. Else what the sale itself wrote down, which
 * is all that is left of one whose member was permanently deleted or whose
 * package is gone.
 */
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import { bookings } from '../../db/schema/bookings'
import { purchases } from '../../db/schema/ledger'
import { classPackages, clientPackages, corporatePackages, ptPackages } from '../../db/schema/packages'
import { workshops } from '../../db/schema/schedule'

export async function saleNames(
  tenantId: string,
  purchaseIds: readonly string[],
): Promise<(purchaseId: string) => string | null> {
  if (purchaseIds.length === 0) return () => null
  const rows = await db
    .select({
      id: purchases.id,
      name: sql<string | null>`coalesce(
        case when ${purchases.kind} = 'cross_location_add_on' then 'Cross-Location Add-On' end,
        ${classPackages.name}, ${ptPackages.name}, ${corporatePackages.name}, ${workshops.name},
        nullif(${purchases.lines}->0->>'description', ''), nullif(${purchases.metadata}->>'item_name', ''))`,
    })
    .from(purchases)
    .leftJoin(clientPackages, and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.purchaseId, purchases.id)))
    .leftJoin(classPackages, eq(classPackages.id, clientPackages.sourceClassPackageId))
    .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
    .leftJoin(corporatePackages, eq(corporatePackages.id, purchases.corporatePackageId))
    .leftJoin(bookings, and(eq(bookings.tenantId, tenantId), eq(bookings.purchaseId, purchases.id), eq(bookings.kind, 'workshop')))
    // Off the booking, or the ticket kept on the Purchase once its member is deleted.
    .leftJoin(
      workshops,
      and(
        eq(workshops.tenantId, tenantId),
        sql`${workshops.id}::text = coalesce(${bookings.workshopId}::text, ${purchases.metadata}->'workshop_ticket'->>'workshop_id')`,
      ),
    )
    .where(and(eq(purchases.tenantId, tenantId), anyOf(purchases.id, [...new Set(purchaseIds)])))
  const byId = new Map(rows.map(r => [r.id, r.name]))
  return id => byId.get(id) ?? null
}
