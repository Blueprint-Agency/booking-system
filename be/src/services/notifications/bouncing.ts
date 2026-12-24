import { sql, type SQL } from 'drizzle-orm'
import { db } from '../../db'

/**
 * The people a studio's email isn't reaching: members and staff whose latest
 * mail outcome in the last 30 days is a bad one. The bell's `email_bouncing`
 * and the Customers page's Bouncing filter both read this, so the number in the
 * bell and the list it opens cannot differ.
 *
 * Outcomes are only those Resend's webhook filed (`outcome_at`), only mail sent
 * to the person's current address counts (so a changed address starts clean),
 * and mail logged with no recipient id (sent before an account existed) has no
 * one to point at.
 */

/** How far back an outcome still counts. */
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000

export interface BouncingPerson {
  id: string
  kind: 'client' | 'staff'
  name: string
  address: string
  status: 'bounced' | 'complained' | 'suppressed'
  at: Date
}

/**
 * The query every reader runs: one row per recipient with an outcome in the
 * window (`latest`), then whatever `tail` selects from the bad ones, so who
 * counts as bouncing is written once.
 */
function latestOutcomes(tenantId: string, now: Date, tail: SQL): SQL {
  const since = new Date(now.getTime() - WINDOW_MS)
  return sql`
    with people as (
      select 'client'::email_recipient_kind as kind, id, name, email
        from clients
       where tenant_id = ${tenantId} and deleted_at is null
      union all
      select 'staff'::email_recipient_kind, id, name, email
        from staff_users
       where tenant_id = ${tenantId} and status <> 'archived'
    ),
    latest as (
      select distinct on (l.recipient_user_kind, l.recipient_user_id)
             p.id, p.kind, p.name, p.email as address, l.status, l.outcome_at as at
        from email_log l
        join people p
          on p.kind = l.recipient_user_kind
         and p.id = l.recipient_user_id
         and lower(btrim(p.email)) = lower(btrim(l.recipient_email))
       where l.tenant_id = ${tenantId}
         and l.status in ('delivered', 'bounced', 'complained', 'suppressed')
         and l.outcome_at > ${since.toISOString()}::timestamptz
         and l.outcome_at <= ${now.toISOString()}::timestamptz
       order by l.recipient_user_kind, l.recipient_user_id, l.outcome_at desc, l.id
    ),
    bouncing as (select * from latest where status <> 'delivered')
    ${tail}
  `
}

/** Everyone whose mail is bouncing, the longest-standing first. */
export async function listBouncing(tenantId: string, now: Date): Promise<BouncingPerson[]> {
  const rows = await db.execute<Omit<BouncingPerson, 'at'> & { at: Date | string }>(
    latestOutcomes(tenantId, now, sql`select * from bouncing order by at, id`),
  )
  return [...rows].map(r => ({ id: r.id, kind: r.kind, name: r.name, address: r.address, status: r.status, at: new Date(r.at) }))
}

/** How many members, and how many staff. */
export async function countBouncing(tenantId: string, now: Date): Promise<{ members: number; staff: number }> {
  const [row] = await db.execute<{ members: number; staff: number }>(
    latestOutcomes(
      tenantId,
      now,
      sql`select count(*) filter (where kind = 'client')::int as members,
                 count(*) filter (where kind = 'staff')::int as staff
            from bouncing`,
    ),
  )
  return { members: row?.members ?? 0, staff: row?.staff ?? 0 }
}
