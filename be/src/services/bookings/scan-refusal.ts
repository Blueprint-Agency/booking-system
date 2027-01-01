/**
 * Keeping a refused scan for the member's own phone (`./scan-result.ts`).
 *
 * The refusal rolls back the scan's transaction (a studio request is one,
 * middleware/tenant.ts), so it is written beside it, on a connection of its
 * own, and in the database, so the member's next read finds it whichever server
 * process answers. The staff's scan neither waits for the write nor fails with
 * it.
 */
import { sql } from 'drizzle-orm'
import { db, outsideTenant, withTenant } from '../../db'
import { scanRefusals } from '../../db/schema/bookings'
import { now as clockNow } from '../../lib/clock'
import type { ErrorCode } from '../../shared/error-codes'
import { reportError } from '../../shared/logger'

const writing = new Set<Promise<void>>()

export function recordScanRefusal(tenantId: string, bookingId: string, code: ErrorCode): void {
  const at = clockNow()
  const write: Promise<void> = outsideTenant(() =>
    withTenant(tenantId, async () => {
      // A booking someone else holds locked is not worth a pooled connection's wait.
      await db.execute(sql`set local lock_timeout = '2s'`)
      await db
        .insert(scanRefusals)
        .values({ tenantId, bookingId, code, refusedAt: at })
        .onConflictDoUpdate({ target: scanRefusals.bookingId, set: { code, refusedAt: at } })
    }),
  )
    .catch(err => reportError(err, 'scan refusal not recorded', { scope: 'scan-refusal', tenantId }))
    .finally(() => writing.delete(write))
  writing.add(write)
}

/** Test seam: resolves once every refusal recorded so far is written. */
export async function scanRefusalsWritten(): Promise<void> {
  await Promise.all(writing)
}
