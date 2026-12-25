import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db'
import { classpassLocationMappings, locations } from '../../db/schema'
import { normaliseClassPassLocation } from './location-name'

/**
 * Which location of the studio a ClassPass review item belongs to: the live
 * one its ClassPass location name is mapped to. An item with none (no name
 * read, an unmapped name, or a name mapped to a location since archived)
 * belongs to every location, because the workspace switcher could reach it at
 * no other: it is listed and counted at each, until someone deals with it.
 */
export type ReviewLocationOf = (locationName: string | null) => { id: string; name: string } | null

/** Reads the studio's mappings once, for placing any number of items. */
export async function reviewLocations(tenantId: string): Promise<ReviewLocationOf> {
  const rows = await db
    .select({ mapped: classpassLocationMappings.locationName, id: locations.id, name: locations.name })
    .from(classpassLocationMappings)
    .innerJoin(
      locations,
      and(eq(locations.tenantId, classpassLocationMappings.tenantId), eq(locations.id, classpassLocationMappings.locationId)),
    )
    .where(and(eq(classpassLocationMappings.tenantId, tenantId), isNull(locations.archivedAt), isNull(locations.deletedAt)))
  const byName = new Map(rows.map(r => [r.mapped, { id: r.id, name: r.name }]))
  return locationName => (locationName && byName.get(normaliseClassPassLocation(locationName))) || null
}

/** Whether an item shows at `locationId`: it is that location's, or no one location's. Every item does with no location given. */
export const showsAt = (at: { id: string } | null, locationId: string | undefined): boolean =>
  !locationId || !at || at.id === locationId
