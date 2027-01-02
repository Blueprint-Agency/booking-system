import { and, eq } from 'drizzle-orm'
import type { db } from '../../db'
import { clients } from '../../db/schema/identity'
import type { Tx } from '../packages/ledger'

/**
 * The member, if the studio has blocked them, or null. The test their own
 * requests are held to (`requireActiveClient`), for a path that books them
 * without one: a waitlist promotion, or staff scheduling what they asked for.
 */
export async function blockedMember(
  reader: typeof db | Tx,
  tenantId: string,
  clientId: string,
): Promise<{ name: string } | null> {
  const [row] = await reader
    .select({ name: clients.name, status: clients.status, deletedAt: clients.deletedAt })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, clientId)))
    .limit(1)
  return row && isBlocked(row) ? { name: row.name } : null
}

/** The same test, on a member's row already read. */
export const isBlocked = (c: Pick<typeof clients.$inferSelect, 'deletedAt' | 'status'>): boolean =>
  c.deletedAt !== null || c.status !== 'active'
