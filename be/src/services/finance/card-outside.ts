import { sql } from 'drizzle-orm'
import { db } from '../../db'

/** Whether the studio has ever taken a card outside the app, so Finance's filter offers it only where it would find something. */
export async function cardOutside(tenantId: string): Promise<boolean> {
  const [row] = await db.execute<{ found: boolean }>(sql`select (
    exists (select 1 from purchases where tenant_id = ${tenantId} and offline_method = 'card' and status in ('paid', 'refunded'))
    or exists (
      select 1 from stripe_payments
      where tenant_id = ${tenantId} and provider = 'manual' and method = 'card' and status in ('succeeded', 'refunded')
    )) as found`)
  return row!.found
}
