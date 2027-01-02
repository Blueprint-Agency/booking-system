import { and, desc, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { db } from '../../db'
import type { InstructorPermission, StaffRole } from '../../db/enums'
import { staffUpdates } from '../../db/schema/attention'
import { staffUsers } from '../../db/schema/identity'
import { tenantTimezone } from '../tenants/tenants'
import { formatWhen, joinParts } from './format'
import { now as clockNow } from '../../lib/clock'
import { dateTime } from '../../shared/date-time'
import { NotFoundError } from '../../shared/errors'
import {
  composePtSessionCancelledByMember,
  composeSessionCancelledByAdmin,
  composeSessionChanged,
  type PtSessionCancelledByMemberPayload,
  type SessionCancelledByAdminPayload,
  type SessionChangedPayload,
  type UpdateCopy,
} from './session-update-copy'

/**
 * Updates: events a staff member should know about, stored when
 * they happen. One row per recipient; the payload is a snapshot, and the copy is
 * composed from it on read, so the wording lives in one tested place and still
 * reads correctly after the subject changes.
 *
 * `recordUpdate` is called from the service that does the act, on the act's own
 * transaction: if the act rolls back, so does the update. The caller leaves the
 * actor out of `recipients`; an update is never written for the person who did
 * the act.
 */

/**
 * A kind nobody is told any more: the Staff page shows who has joined. The
 * database still knows it, and rows written before it was dropped stay until
 * retention deletes them, so every read leaves them out.
 */
const RETIRED_KIND = 'staff_joined'

export type StaffUpdateKind = Exclude<(typeof staffUpdates.$inferInsert)['kind'], typeof RETIRED_KIND>

/** What `leave_decided` snapshots: enough to write the sentence and link the request. */
export interface LeaveDecidedPayload {
  leaveRequestId: string
  outcome: 'approved' | 'rejected' | 'revoked'
  /** 'annual' | 'medical' | 'study' */
  leaveType: string
  /** The dates as the applicant filed them: "18 Aug 2026 – 20 Aug 2026". */
  range: string
  /** The admin's reason, for a decline. */
  reason: string | null
  /** The admin who decided it. */
  actorName: string
}

/** What `session_assigned` snapshots: the sentence's parts, and where it links. */
export interface SessionAssignedPayload {
  sessionKind: 'class' | 'pt' | 'workshop' | 'corporate'
  /** The class or PT session the link opens; a workshop or corporate session has no page. */
  sessionId: string
  actorName: string
  /** "Vinyasa", "a private session", a workshop's name. */
  what: string
  /** "Tue 28 Oct, 7:00 pm" in the studio's zone; null when a workshop has no day yet. */
  when: string | null
  /** The session's day in the studio's zone, `YYYY-MM-DD`: where a page-less session links. */
  date: string | null
  /** Added as a supporting instructor rather than the main one. */
  supporting: boolean
  /** Set for a series: "every Tuesday at 7:00 pm from Tue 28 Oct". Its `sessionId` is the first class. */
  series: { weekday: string; time: string; from: string } | null
  /** The class had already started: a correction of who taught it, not a class to come. */
  started?: boolean
}

/** `class_cancelled_by_instructor`: the class, who cancelled it, why, and what it cost. */
export interface ClassCancelledByInstructorPayload {
  classId: string
  className: string
  instructorName: string
  /** The class's start, in the studio's zone: "Tue 28 Oct, 7:00 pm". */
  when: string
  reason: string
  refundedCount: number
}

/** `pt_session_cancelled_by_instructor`. */
export interface PtSessionCancelledByInstructorPayload {
  ptSessionId: string
  instructorName: string
  memberName: string
  when: string
}

/** `permissions_changed`: which Instructor Permissions were switched on and off. */
export interface PermissionsChangedPayload {
  actorName: string
  granted: InstructorPermission[]
  revoked: InstructorPermission[]
}

export interface UpdatePayloads {
  leave_decided: LeaveDecidedPayload
  session_assigned: SessionAssignedPayload
  class_cancelled_by_instructor: ClassCancelledByInstructorPayload
  pt_session_cancelled_by_instructor: PtSessionCancelledByInstructorPayload
  permissions_changed: PermissionsChangedPayload
  session_changed: SessionChangedPayload
  session_cancelled_by_admin: SessionCancelledByAdminPayload
  pt_session_cancelled_by_member: PtSessionCancelledByMemberPayload
}

/** Every active admin of the studio but `exceptStaffId`: the actor, who is never told of their own act. */
export async function activeAdminIds(tenantId: string, exceptStaffId?: string): Promise<string[]> {
  const rows = await db
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.role, 'admin'),
        eq(staffUsers.status, 'active'),
        isNull(staffUsers.deletedAt),
        ...(exceptStaffId ? [ne(staffUsers.id, exceptStaffId)] : []),
      ),
    )
  return rows.map(r => r.id)
}

/** A staff member's name for a payload, with `fallback` if the row is gone. */
export async function staffNameFor(tenantId: string, staffId: string, fallback: string): Promise<string> {
  const [row] = await db
    .select({ name: staffUsers.name })
    .from(staffUsers)
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, staffId)))
    .limit(1)
  return row?.name ?? fallback
}

/** `at` as the studio writes it ("Tue 28 Oct, 7:00 pm"), for a payload. */
export async function studioWhen(tenantId: string, at: Date): Promise<string> {
  return formatWhen(at, await tenantTimezone(tenantId))
}

const PERMISSION_PHRASE: Record<InstructorPermission, string> = {
  take_pt_bookings: 'manage PT sessions',
  schedule_classes: 'schedule classes',
  // Never written now that every Instructor holds it; updates from before say it.
  manage_rosters: 'manage rosters',
}

const phraseList = (items: readonly string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

/** Write one update per recipient, in the caller's transaction. */
export async function recordUpdate<K extends StaffUpdateKind>(
  tenantId: string,
  kind: K,
  recipientStaffIds: readonly string[],
  payload: UpdatePayloads[K],
  subjectClientId?: string,
): Promise<void> {
  const recipients = [...new Set(recipientStaffIds)]
  if (recipients.length === 0) return
  const at = clockNow()
  await db.insert(staffUpdates).values(
    recipients.map(recipientStaffId => ({
      tenantId,
      recipientStaffId,
      kind,
      payload,
      subjectClientId: subjectClientId ?? null,
      createdAt: at,
    })),
  )
}

// ── Reading ────────────────────────────────────────────────────────────────

export interface UpdateView {
  id: string
  kind: string
  title: string
  detail: string | null
  href: string | null
  created_at: string
  read_at: string | null
}

export interface UpdateReader {
  tenantId: string
  staffId: string
  role: StaffRole
}

const LEAVE_DATE = '(\\d{1,2}) ([A-Z][a-z]{2}) (\\d{4})'
const LEAVE_RANGE = new RegExp(`^${LEAVE_DATE}(?: – ${LEAVE_DATE})?(.*)$`)

/**
 * "18–20 Aug" from the snapshot's "18 Aug 2026 – 20 Aug 2026", keeping a half
 * day's "(morning)". An Update lives 90 days, so the year is only written when
 * the leave spans two.
 */
function shortRange(range: string): string {
  const m = LEAVE_RANGE.exec(range)
  if (!m) return range
  const [, day, month, year, toDay, toMonth, toYear, rest] = m
  if (!toDay) return `${day} ${month}${rest}`
  if (year !== toYear) return `${day} ${month} – ${toDay} ${toMonth} ${toYear}${rest}`
  return (month === toMonth ? `${day}–${toDay} ${month}` : `${day} ${month} – ${toDay} ${toMonth}`) + rest
}

/** What a session a person was put on is called in a title: "class: Vinyasa", "PT session". */
function assignedName(p: SessionAssignedPayload): string {
  switch (p.sessionKind) {
    case 'class':
      return `class: ${p.what}`
    case 'workshop':
      return `workshop: ${p.what}`
    case 'pt':
      return 'PT session'
    case 'corporate':
      return 'corporate session'
  }
}

const compose: { [K in StaffUpdateKind]: (p: UpdatePayloads[K], role: StaffRole) => UpdateCopy } = {
  leave_decided: (p, role) => {
    // An admin's own leave is under My leave; an instructor's under Leave.
    const href = `${role === 'admin' ? '/admin/my-leave' : '/instructor/leave'}?request=${p.leaveRequestId}`
    const dates = shortRange(p.range)
    if (p.outcome === 'approved') return { title: `Leave approved: ${dates}`, detail: null, href }
    if (p.outcome === 'rejected') {
      return { title: `Leave declined: ${dates}`, detail: joinParts(p.reason && `“${p.reason}”`, p.actorName), href }
    }
    return { title: `Leave cancelled: ${dates}`, detail: `By ${p.actorName}`, href }
  },
  session_assigned: (p, role) => {
    // A workshop or corporate session has no page of its own: the schedule on its day.
    const href =
      p.sessionKind === 'class'
        ? `/${role}/schedule/class/${p.sessionId}`
        : p.sessionKind === 'pt'
          ? `/${role}/schedule/pt/${p.sessionId}`
          : `/${role}/schedule${p.date ? `?date=${p.date}` : ''}`
    // Whose corporate session it is: the snapshot calls it "a corporate session for {client}".
    const client = p.sessionKind === 'corporate' ? p.what.replace(/^a corporate session for /, '') : null
    return {
      title: p.started
        ? `Recorded as your ${assignedName(p)}`
        : `New ${p.series ? 'weekly ' : ''}${assignedName(p)}`,
      detail: joinParts(
        client,
        p.series ? `${p.series.weekday}s ${p.series.time} from ${p.series.from}` : p.when,
        p.supporting && 'supporting',
        `by ${p.actorName}`,
      ),
      href,
    }
  },
  class_cancelled_by_instructor: p => ({
    title: `Class cancelled: ${p.className}`,
    detail: joinParts(p.when, `by ${p.instructorName}`, p.refundedCount > 0 && `credits returned to ${p.refundedCount} ${p.refundedCount === 1 ? 'member' : 'members'}`, `“${p.reason}”`),
    href: `/admin/schedule/class/${p.classId}`,
  }),
  pt_session_cancelled_by_instructor: p => ({
    title: 'PT session cancelled',
    detail: joinParts(p.memberName, p.when, `by ${p.instructorName}`),
    href: `/admin/schedule/pt/${p.ptSessionId}`,
  }),
  permissions_changed: p => ({
    title: 'Your permissions changed',
    detail: joinParts(
      p.granted.length > 0 && `Can now ${phraseList(p.granted.map(k => PERMISSION_PHRASE[k]))}`,
      p.revoked.length > 0 && `${p.granted.length ? "can't" : "Can't"} ${phraseList(p.revoked.map(k => PERMISSION_PHRASE[k]))}`,
    ),
    href: '/instructor/profile',
  }),
  session_changed: composeSessionChanged,
  session_cancelled_by_admin: composeSessionCancelledByAdmin,
  pt_session_cancelled_by_member: composePtSessionCancelledByMember,
}

export const UPDATES_PAGE_SIZE = 20

/** The cursor is the last row's time and id: `2026-10-27T01:02:03.456Z_<uuid>`. */
const CURSOR = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const cursorTime = dateTime('An updates cursor')
/** The shape, and a time that exists: `2026-02-30T00:00:00Z` has the shape and no day, and Postgres refuses it. */
export const isUpdatesCursor = (s: string) => {
  const match = CURSOR.exec(s)
  return match !== null && cursorTime.safeParse(match[1]).success
}

/** The reader's own updates, less the kind nobody is told any more. */
const ownUpdates = (reader: UpdateReader) =>
  and(
    eq(staffUpdates.tenantId, reader.tenantId),
    eq(staffUpdates.recipientStaffId, reader.staffId),
    ne(staffUpdates.kind, RETIRED_KIND),
  )

type UpdateRow = typeof staffUpdates.$inferSelect

// ── Bursts ─────────────────────────────────────────────────────────────────

/**
 * Setting up a timetable tells its instructor once per class or series, and
 * ending a series once per class it cancels, all in a few minutes: one thing
 * that happened, so one row. Moving a day's classes does the same, once per
 * class. Assignments, cancellations, or changes of time and place, by the same
 * person, next to each other in the list and no more than `BURST_GAP_MS` apart,
 * are read as one. They stay separate rows in the table, and a read one is never
 * folded into an unread one, so what is new still shows as new.
 *
 * Of the `session_changed` Updates only `BURST_CHANGES` fold: being taken off a
 * session, or given a different lead, matters on its own. So does being recorded
 * on a class that had started: it is not one "added to your schedule".
 *
 * `inBurst` and `sameBurst` (over rows) and `inBurstSql` and `unreadUpdateCount`
 * (in SQL) are the same rule: change both together.
 */
const BURST_KINDS: readonly string[] = ['session_assigned', 'session_cancelled_by_admin']
const BURST_CHANGES: readonly string[] = ['moved', 'changed']
const BURST_GAP_MS = 10 * 60 * 1000

/** Whether an Update is of a sort that folds at all. */
const inBurst = (r: UpdateRow): boolean =>
  (BURST_KINDS.includes(r.kind) && !(r.payload as Partial<SessionAssignedPayload>).started) ||
  (r.kind === 'session_changed' && BURST_CHANGES.includes((r.payload as SessionChangedPayload).change))

const inBurstSql = sql`(
  (${staffUpdates.kind}::text in ${BURST_KINDS} and coalesce(${staffUpdates.payload} ->> 'started', 'false') <> 'true')
  or (${staffUpdates.kind}::text = 'session_changed' and coalesce(${staffUpdates.payload} ->> 'change' in ${BURST_CHANGES}, false))
)`

const actorOf = (r: UpdateRow) => (r.payload as { actorName?: string }).actorName

const sameBurst = (newer: UpdateRow, older: UpdateRow): boolean =>
  inBurst(newer) &&
  inBurst(older) &&
  older.kind === newer.kind &&
  actorOf(newer) === actorOf(older) &&
  (newer.readAt === null) === (older.readAt === null) &&
  newer.createdAt.getTime() - older.createdAt.getTime() <= BURST_GAP_MS

/** Newest-first rows, cut into bursts; a row that is part of none is a burst of one. */
function intoBursts(rows: readonly UpdateRow[]): UpdateRow[][] {
  const bursts: UpdateRow[][] = []
  for (const row of rows) {
    const current = bursts.at(-1)
    if (current && sameBurst(current.at(-1)!, row)) current.push(row)
    else bursts.push([row])
  }
  return bursts
}

function burstView(burst: UpdateRow[], role: StaffRole): UpdateView {
  const newest = burst[0]!
  const copy =
    burst.length === 1
      ? (compose[newest.kind as StaffUpdateKind] as (p: unknown, role: StaffRole) => UpdateCopy)(newest.payload, role)
      : burstCopy(burst, role)
  return {
    // Reading the newest reads the whole burst (`markUpdateRead`).
    id: newest.id,
    kind: newest.kind,
    ...copy,
    created_at: newest.createdAt.toISOString(),
    read_at: newest.readAt ? newest.readAt.toISOString() : null,
  }
}

/** Minutes into the day of a snapshot's "Tue 28 Oct, 7:00 pm": what orders two sessions on one date. */
function clockOf(when: string | null): number {
  const m = /(\d{1,2}):(\d{2}) (am|pm)$/.exec(when ?? '')
  return m ? (Number(m[1]) % 12) * 60 + Number(m[2]) + (m[3] === 'pm' ? 720 : 0) : 0
}

/**
 * Changes to one session, newest first, as the one change they add up to: where
 * it stands now, and the time it had before the first move.
 */
function sameSessionChanged(changes: SessionChangedPayload[]): SessionChangedPayload {
  const newest = changes[0]!
  const firstMove = changes.filter(c => c.change === 'moved').at(-1)
  if (!firstMove) return { ...newest, parts: [...new Set(changes.flatMap(c => c.parts ?? []))] }
  return { ...newest, change: 'moved', from: firstMove.from === newest.when ? null : firstMove.from }
}

/**
 * "6 classes added to your schedule", "3 classes cancelled", "6 classes
 * changed": which ones is what the schedule shows, opened on the first of them.
 * A series is one Update for many classes, so a burst holding one says "New
 * classes" rather than miscount; and a session changed twice is one session.
 */
function burstCopy(burst: UpdateRow[], role: StaffRole): UpdateCopy {
  const { kind } = burst[0]!
  let payloads = burst.map(r => r.payload as SessionAssignedPayload | SessionCancelledByAdminPayload | SessionChangedPayload)
  if (kind === 'session_changed') {
    const changes = payloads as SessionChangedPayload[]
    // Each session once, as its newest change left it.
    const latest = changes.filter((c, i) => changes.findIndex(o => o.sessionId === c.sessionId) === i)
    if (latest.length === 1) return composeSessionChanged(sameSessionChanged(changes), role)
    payloads = latest
  }
  const all = payloads.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || clockOf(a.when) - clockOf(b.when))
  const noun = all.every(p => p.sessionKind === 'class') ? 'classes' : 'sessions'
  const first = all.find(p => p.date)
  const href = `/${role}/schedule${first ? `?date=${first.date}` : ''}`
  const actor = all[0]!.actorName
  if (kind !== 'session_assigned') {
    return {
      title: `${all.length} ${noun} ${kind === 'session_changed' ? 'changed' : 'cancelled'}`,
      detail: joinParts(first?.when && `${first.when} and ${all.length - 1} more`, `by ${actor}`),
      href,
    }
  }
  const hasSeries = all.some(p => 'series' in p && p.series)
  return {
    title: hasSeries ? `New ${noun} on your schedule` : `${burst.length} ${noun} added to your schedule`,
    detail: `By ${actor}`,
    href,
  }
}

/** The most rows one page reads to fill itself: a burst longer than this goes on over the page. */
const UPDATES_READ_MAX = 300

/** Unread rows of the Updates tab, a burst counted once: each unread row the one listed after it isn't folded into. */
export async function unreadUpdateCount(reader: UpdateReader): Promise<number> {
  const mine = ownUpdates(reader)
  const [row] = await db.execute<{ n: number }>(sql`
    with recent as (
      select ${staffUpdates.kind} as kind,
             ${inBurstSql} as in_burst,
             ${staffUpdates.payload} ->> 'actorName' as actor,
             ${staffUpdates.createdAt} as at,
             ${staffUpdates.readAt} is null as unread,
             ${staffUpdates.id} as id
        from ${staffUpdates}
       where ${mine}
         and ${staffUpdates.createdAt} >= (
           select min(${staffUpdates.createdAt}) from ${staffUpdates} where ${mine} and ${staffUpdates.readAt} is null
         )
    ),
    beside as (
      select *,
             lag(kind) over newest_first as newer_kind,
             lag(in_burst) over newest_first as newer_in_burst,
             lag(actor) over newest_first as newer_actor,
             lag(at) over newest_first as newer_at,
             lag(unread) over newest_first as newer_unread
        from recent
      window newest_first as (order by at desc, id desc)
    )
    select count(*)::int as n
      from beside
     where unread
       and not coalesce(
         in_burst
           and newer_in_burst
           and newer_kind = kind
           and newer_actor = actor
           and newer_unread
           and newer_at - at <= ${BURST_GAP_MS} * interval '1 millisecond',
         false
       )
  `)
  return row?.n ?? 0
}

/** The Updates tab: this person's updates, newest first, one page at a time. */
export async function listUpdates(
  reader: UpdateReader,
  opts: { before?: string | undefined } = {},
): Promise<{ items: UpdateView[]; next_cursor: string | null }> {
  const cursor = opts.before ? CURSOR.exec(opts.before) : null
  const rows = await db
    .select()
    .from(staffUpdates)
    .where(
      and(
        ownUpdates(reader),
        cursor
          ? sql`(${staffUpdates.createdAt}, ${staffUpdates.id}) < (${cursor[1]}::timestamptz, ${cursor[2]}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(staffUpdates.createdAt), desc(staffUpdates.id))
    .limit(UPDATES_READ_MAX)

  const bursts = intoBursts(rows)
  const page = bursts.slice(0, UPDATES_PAGE_SIZE)
  const last = page.at(-1)?.at(-1)
  const more = bursts.length > page.length || rows.length === UPDATES_READ_MAX
  return {
    items: page.map(burst => burstView(burst, reader.role)),
    next_cursor: more && last ? `${last.createdAt.toISOString()}_${last.id}` : null,
  }
}

/**
 * Mark one of the caller's own updates read, with the rest of its burst: the
 * tab shows them as the one row that was opened. Someone else's is a 404, as if
 * it did not exist.
 */
export async function markUpdateRead(reader: UpdateReader, id: string): Promise<void> {
  const [row] = await db
    .select()
    .from(staffUpdates)
    .where(and(ownUpdates(reader), eq(staffUpdates.id, id)))
    .limit(1)
  if (!row) throw new NotFoundError('update_not_found')
  // Already read keeps its first time.
  if (row.readAt) return
  let ids = [row.id]
  if (inBurst(row)) {
    const from = await db
      .select()
      .from(staffUpdates)
      .where(
        and(
          ownUpdates(reader),
          sql`(${staffUpdates.createdAt}, ${staffUpdates.id}) <= (${row.createdAt.toISOString()}::timestamptz, ${row.id}::uuid)`,
        ),
      )
      .orderBy(desc(staffUpdates.createdAt), desc(staffUpdates.id))
      .limit(UPDATES_READ_MAX)
    const [burst] = intoBursts(from)
    if (burst?.[0]?.id === row.id) ids = burst.map(r => r.id)
  }
  await db
    .update(staffUpdates)
    .set({ readAt: clockNow() })
    .where(and(ownUpdates(reader), inArray(staffUpdates.id, ids), isNull(staffUpdates.readAt)))
}

export async function markAllUpdatesRead(reader: UpdateReader): Promise<void> {
  await db
    .update(staffUpdates)
    .set({ readAt: clockNow() })
    .where(
      and(
        eq(staffUpdates.tenantId, reader.tenantId),
        eq(staffUpdates.recipientStaffId, reader.staffId),
        isNull(staffUpdates.readAt),
      ),
    )
}

// ── Retention ──────────────────────────────────────────────────────────────

export const UPDATE_RETENTION_DAYS = 90

/** Delete this studio's updates older than 90 days (run per tenant by the daily job). */
export async function pruneStaffUpdates(): Promise<number> {
  const cutoff = new Date(clockNow().getTime() - UPDATE_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const gone = await db.delete(staffUpdates).where(lt(staffUpdates.createdAt, cutoff)).returning({ id: staffUpdates.id })
  return gone.length
}
