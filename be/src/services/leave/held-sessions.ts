/**
 * The sessions an instructor still holds on days they are away.
 *
 * Medical leave may be filed, and approved, over sessions already in the
 * instructor's name (`./requests.ts`): the sessions stay as they are, and an
 * admin finds a substitute. Nothing is stored about it. A session needs one
 * while somebody on it, leading or supporting, has pending or approved leave
 * over it, and stops when they come off it, it is cancelled or moved, or the
 * leave ends early.
 */
import { and, eq, gte, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import { leaveRequests } from '../../db/schema/leave'
import { staffUsers } from '../../db/schema/identity'
import { workshopDays } from '../../db/schema/schedule'
import { localDate } from '../../lib/studio-time'
import type { EventKind } from '../schedule/occupancy'
import { exec, type Tx } from '../schedule/roster'
import { tenantTimezone } from '../tenants/tenants'
import { leaveWindow, OCCUPYING_STATUSES } from './rules'

export interface HeldSession {
  kind: EventKind
  id: string
  /** What its page is opened by: the workshop, for a workshop day. */
  pageId: string
  title: string
  locationId: string | null
  startsAt: Date
  endsAt: Date
}

interface Away {
  staffId: string
  startsAt: Date
  endsAt: Date
}

/** The sessions not over at `now` that each of these people is on while they are away, soonest first. */
async function heldBy<T extends Away>(
  tenantId: string,
  away: readonly T[],
  now: Date,
  tx?: Tx,
): Promise<{ away: T; session: HeldSession }[]> {
  if (away.length === 0) return []
  const windows = sql.join(
    away.map((a, i) => sql`(${i}::int, ${a.staffId}::uuid, ${a.startsAt.toISOString()}::timestamptz, ${a.endsAt.toISOString()}::timestamptz)`),
    sql`, `,
  )
  const live = (t: 'c' | 'p' | 'w' | 'x') => sql`${sql.raw(t)}.tenant_id = ${tenantId} and ${sql.raw(t)}.lifecycle = 'active'`
  const rows = await exec(tx).execute<{
    n: number
    kind: EventKind
    id: string
    page_id: string
    title: string
    location_id: string | null
    starts_at: string
    ends_at: string
  }>(sql`
    with away (n, staff_id, starts_at, ends_at) as (values ${windows}),
    taught (kind, id, page_id, title, location_id, starts_at, ends_at, staff_id) as (
      select 'class', c.id, c.id, t.name, c.location_id, c.starts_at, c.ends_at, c.main_instructor_id
        from classes c join class_types t on t.id = c.class_type_id where ${live('c')}
      union
      select 'class', c.id, c.id, t.name, c.location_id, c.starts_at, c.ends_at, s.instructor_id
        from classes c join class_types t on t.id = c.class_type_id
        join class_supporting_instructors s on s.class_id = c.id where ${live('c')}
      union
      select 'pt_session', p.id, p.id, 'Private session', p.location_id, p.starts_at, p.ends_at, p.instructor_id
        from pt_sessions p where ${live('p')}
      union
      select 'pt_session', p.id, p.id, 'Private session', p.location_id, p.starts_at, p.ends_at, s.instructor_id
        from pt_sessions p join pt_session_supporting_instructors s on s.pt_session_id = p.id where ${live('p')}
      union
      select 'workshop_day', d.id, w.id, w.name, w.location_id, d.starts_at, d.ends_at, s.instructor_id
        from workshops w join workshop_days d on d.workshop_id = w.id
        join workshop_instructors s on s.workshop_id = w.id where ${live('w')}
      union
      select 'corporate_session', x.id, x.id, x.client_name, x.location_id, x.starts_at, x.ends_at, x.main_instructor_id
        from corporate_sessions x where ${live('x')}
      union
      select 'corporate_session', x.id, x.id, x.client_name, x.location_id, x.starts_at, x.ends_at, s.instructor_id
        from corporate_sessions x join corporate_session_supporting_instructors s on s.corporate_session_id = x.id where ${live('x')}
    )
    select away.n, taught.* from taught
    join away on away.staff_id = taught.staff_id
      and taught.starts_at < away.ends_at and taught.ends_at > away.starts_at
    where taught.ends_at > ${now.toISOString()}::timestamptz
    order by taught.starts_at, taught.id`)
  return [...rows].map(r => ({
    away: away[Number(r.n)]!,
    session: {
      kind: r.kind,
      id: r.id,
      pageId: r.page_id,
      title: r.title,
      locationId: r.location_id,
      startsAt: new Date(r.starts_at),
      endsAt: new Date(r.ends_at),
    },
  }))
}

/** What `staffId` is on over one stretch of leave: what the refusal, the request and its email name. */
export async function sessionsHeldOver(tenantId: string, away: Away, now: Date, tx?: Tx): Promise<HeldSession[]> {
  return (await heldBy(tenantId, [away], now, tx)).map(h => h.session)
}

export interface SessionToCover extends HeldSession {
  /** Who is away, by name: usually one. */
  away: string[]
  /** The leave requests they are away on. */
  leaveIds: string[]
}

/** Which of these workshops run over more than one day. */
export async function workshopsOfSeveralDays(tenantId: string, workshopIds: string[]): Promise<Set<string>> {
  if (workshopIds.length === 0) return new Set()
  const rows = await db
    .select({ id: workshopDays.workshopId })
    .from(workshopDays)
    .where(and(eq(workshopDays.tenantId, tenantId), inArray(workshopDays.workshopId, workshopIds)))
    .groupBy(workshopDays.workshopId)
    .having(sql`count(*) > 1`)
  return new Set(rows.map(r => r.id))
}

/** Every session of the studio still to finish that somebody on it is away for. */
export async function sessionsToCover(tenantId: string, now: Date): Promise<SessionToCover[]> {
  const timezone = await tenantTimezone(tenantId)
  const leave = await db
    .select({
      id: leaveRequests.id,
      staffId: leaveRequests.staffUserId,
      name: staffUsers.name,
      startDate: leaveRequests.startDate,
      endDate: leaveRequests.endDate,
      halfDay: leaveRequests.halfDay,
    })
    .from(leaveRequests)
    .innerJoin(staffUsers, and(eq(staffUsers.tenantId, leaveRequests.tenantId), eq(staffUsers.id, leaveRequests.staffUserId)))
    .where(
      and(
        eq(leaveRequests.tenantId, tenantId),
        inArray(leaveRequests.status, [...OCCUPYING_STATUSES]),
        gte(leaveRequests.endDate, localDate(timezone, now)),
      ),
    )
  const held = await heldBy(
    tenantId,
    leave.map(l => ({ id: l.id, staffId: l.staffId, name: l.name, ...leaveWindow(timezone, l.startDate, l.endDate, l.halfDay) })),
    now,
  )
  const byId = new Map<string, SessionToCover>()
  for (const { away, session } of held) {
    const row = byId.get(session.id) ?? { ...session, away: [], leaveIds: [] }
    if (!row.away.includes(away.name)) row.away.push(away.name)
    if (!row.leaveIds.includes(away.id)) row.leaveIds.push(away.id)
    byId.set(session.id, row)
  }
  return [...byId.values()]
}
