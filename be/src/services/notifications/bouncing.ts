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
 *
 * Only a recipient with a bad outcome in the window can have one as their
 * latest, so those few are found first (`suspects`, by `email_log_outcome_idx`)
 * and only their mail is read, not everything the studio sent in the window.
 */
function latestOutcomes(tenantId: string, now: Date, tail: SQL): SQL {
  const since = new Date(now.getTime() - WINDOW_MS)
  return sql`
    with suspects as materialized (
      select distinct recipient_user_kind as kind, recipient_user_id as id
        from email_log
       where tenant_id = ${tenantId}
         and status in ('bounced', 'complained', 'suppressed')
         and outcome_at > ${since.toISOString()}::timestamptz
         and outcome_at <= ${now.toISOString()}::timestamptz
         and recipient_user_id is not null
    ),
    people as (
      select s.kind, c.id, c.name, c.email
        from suspects s join clients c on s.kind = 'client' and c.id = s.id
       where c.tenant_id = ${tenantId} and c.deleted_at is null
      union all
      select s.kind, u.id, u.name, u.email
        from suspects s join staff_users u on s.kind = 'staff' and u.id = s.id
       where u.tenant_id = ${tenantId} and u.status <> 'archived'
    ),
    latest as (
      select distinct on (l.recipient_user_kind, l.recipient_user_id)
             p.id, p.kind, p.name, p.email as address, l.status, l.outcome_at as at
        from people p
        join email_log l
          on l.recipient_user_kind = p.kind
         and l.recipient_user_id = p.id
         and lower(btrim(l.recipient_email)) = lower(btrim(p.email))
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
