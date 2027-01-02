/**
 * A booking's **Status history** (`booking_status_changes`): who or what changed
 * its status, from what to what, how and when. The only writer, and the one read.
 *
 * Written in the transaction that makes the change, by every path that changes a
 * class or private session booking: a scan, a typed code, staff by hand, the
 * member's own cancel, a whole-class cancel, a Refund's Void, a moved class that
 * takes early marks back, a waitlist promotion, a ClassPass email. Workshops have
 * no status here.
 *
 * `recordStatusChange` is called **before** the change, with the booking held:
 * it reads what the status is from the booking itself, so no caller can name the
 * wrong one, and a check-in about to be deleted is still there to be kept.
 *
 * A booking from before the table existed has no first row. Its history then says
 * what its other rows show — the check-in, the cancellation, the credit ledger —
 * and where they name nobody, neither does this.
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import type { BookingChangeActor, BookingChangeMethod, BookingStatus, CancellationSource } from '../../db/enums'
import { bookings, bookingStatusChanges, cancellations, checkIns, waitlistEntries } from '../../db/schema/bookings'
import { staffUsers } from '../../db/schema/identity'
import { creditMovements } from '../../db/schema/ledger'
import { classes, ptSessions } from '../../db/schema/schedule'
import { ForbiddenError, NotFoundError } from '../../shared/errors'
import type { Tx } from '../schedule/roster'
import { bookingStatusSql } from './status'

/** Who or what makes a change, and how. */
export interface ChangeMaker {
  method: BookingChangeMethod
  actor: BookingChangeActor
  staffId: string | null
}

/** The client, in the member app. */
export const BY_CLIENT: ChangeMaker = { method: 'client_app', actor: 'client', staffId: null }
/** The studio's machinery, nobody having chosen it for this booking. */
export const BY_SYSTEM: ChangeMaker = { method: 'system', actor: 'system', staffId: null }
/** A staff member: by hand, unless they scanned or typed the booking's code. */
export const byStaff = (staffId: string | null | undefined, method: 'qr' | 'code' | 'manual' = 'manual'): ChangeMaker => ({
  method,
  actor: 'staff',
  staffId: staffId ?? null,
})

/** Who a cancel's source says made it. A member's cancel on ClassPass reached the studio by its email. */
export const byCancelSource = (source: CancellationSource, staffId: string | null | undefined): ChangeMaker =>
  source === 'client' ? BY_CLIENT : source === 'admin' || source === 'instructor' ? byStaff(staffId) : BY_SYSTEM

/** Who booked, as the booking path is told it. */
export const byBooker = (by: { staffId: string } | 'member' | 'system'): ChangeMaker =>
  by === 'member' ? BY_CLIENT : by === 'system' ? BY_SYSTEM : byStaff(by.staffId)

/** A booking was just made: the first row of its history. */
export async function recordBooked(tx: Tx, tenantId: string, bookingId: string, by: ChangeMaker): Promise<void> {
  await tx
    .insert(bookingStatusChanges)
    .values({ tenantId, bookingId, toStatus: 'booked', method: by.method, actor: by.actor, actedByStaffId: by.staffId })
}

/**
 * These bookings are about to become `to`. Called before any of their rows
 * change; one already `to` writes nothing.
 *
 * A mark this table never recorded, made before it existed, is written down
 * first from its check-in: the change may delete that row, and who marked them
 * would go with it.
 */
export async function recordStatusChange(
  tx: Tx,
  tenantId: string,
  bookingIds: readonly string[],
  to: BookingStatus,
  by: ChangeMaker,
): Promise<void> {
  if (bookingIds.length === 0) return
  const ids = sql.join(bookingIds.map(id => sql`${id}::uuid`), sql`, `)
  await tx.execute(sql`
    insert into booking_status_changes (tenant_id, booking_id, from_status, to_status, method, actor, acted_by_staff_id, created_at)
    select ci.tenant_id, ci.booking_id, 'booked', 'attended', ci.method::text::booking_change_method, 'staff',
      ci.checked_in_by_staff_id, ci.checked_in_at
    from check_ins ci
    join bookings b on b.tenant_id = ci.tenant_id and b.id = ci.booking_id
    left join classes c on c.tenant_id = b.tenant_id and c.id = b.class_id
    left join pt_sessions ps on ps.tenant_id = b.tenant_id and ps.id = b.pt_session_id
    where ci.tenant_id = ${tenantId}::uuid and ci.booking_id in (${ids})
      and b.kind <> 'workshop'
      -- Not an import's stand-in (isImported).
      and ci.checked_in_at is distinct from coalesce(c.starts_at, ps.starts_at)
      and not exists (
        select 1 from booking_status_changes h
        where h.booking_id = ci.booking_id and h.to_status = 'attended' and h.created_at >= ci.checked_in_at
      )`)
  await tx.execute(sql`
    insert into booking_status_changes (tenant_id, booking_id, from_status, to_status, method, actor, acted_by_staff_id)
    select b.tenant_id, b.id, ${bookingStatusSql('b', 'x')}::booking_status, ${to}::booking_status,
      ${by.method}::booking_change_method, ${by.actor}::booking_change_actor, ${by.staffId}::uuid
    from bookings b
    left join cancellations x on x.tenant_id = b.tenant_id and x.booking_id = b.id
    where b.tenant_id = ${tenantId}::uuid and b.id in (${ids})
      and b.kind <> 'workshop'
      and ${bookingStatusSql('b', 'x')} <> ${to}`)
}

/**
 * A cancelled class booking is about to be brought back, and its `cancellations`
 * row to go. One cancelled before this table existed has no line of its own
 * here, so who cancelled it, and when, are written down first. Not an import's,
 * whose dates are stand-ins (`isImported`).
 */
export async function rememberCancellation(tx: Tx, tenantId: string, bookingId: string): Promise<void> {
  const [row] = await tx
    .select({
      status: bookingStatusSql('bookings', 'cancellations'),
      source: cancellations.source,
      staffId: cancellations.cancelledByStaffId,
      at: cancellations.cancelledAt,
      bookedAt: bookings.bookedAt,
      cancelledAt: bookings.cancelledAt,
      startsAt: classes.startsAt,
    })
    .from(bookings)
    .innerJoin(cancellations, and(eq(cancellations.tenantId, bookings.tenantId), eq(cancellations.bookingId, bookings.id)))
    .innerJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .limit(1)
  if (!row || isImported(row)) return
  const [known] = await tx
    .select({ id: bookingStatusChanges.id })
    .from(bookingStatusChanges)
    .where(
      and(
        eq(bookingStatusChanges.tenantId, tenantId),
        eq(bookingStatusChanges.bookingId, bookingId),
        inArray(bookingStatusChanges.toStatus, ['late_cancel', 'cancelled']),
      ),
    )
    .limit(1)
  if (known) return
  const by = byCancelSource(row.source, row.staffId)
  await tx.insert(bookingStatusChanges).values({
    tenantId,
    bookingId,
    fromStatus: 'booked',
    toStatus: row.status,
    method: by.method,
    actor: by.actor,
    actedByStaffId: by.staffId,
    createdAt: row.at,
  })
}

/* ── Reading ───────────────────────────────────────────────────────── */

/** One line of a booking's history. Each part is null where nothing recorded it. */
export interface StatusChange {
  /** Null on the line that made the booking. */
  from: BookingStatus | null
  to: BookingStatus
  method: BookingChangeMethod | null
  actor: BookingChangeActor | null
  staffName: string | null
  at: Date | null
}

/**
 * Each booking's latest recorded change, its booking being made left out: what
 * the table's Method and Updated by show. One query, however many bookings.
 */
export async function latestChanges(tenantId: string, bookingIds: readonly string[]): Promise<Map<string, StatusChange>> {
  if (bookingIds.length === 0) return new Map()
  const rows = await db
    .selectDistinctOn([bookingStatusChanges.bookingId], { bookingId: bookingStatusChanges.bookingId, ...changeColumns })
    .from(bookingStatusChanges)
    .leftJoin(staffUsers, staffOfChange)
    .where(
      and(
        eq(bookingStatusChanges.tenantId, tenantId),
        inArray(bookingStatusChanges.bookingId, [...bookingIds]),
        sql`${bookingStatusChanges.fromStatus} is not null`,
      ),
    )
    .orderBy(bookingStatusChanges.bookingId, sql`${bookingStatusChanges.createdAt} desc`)
  return new Map(rows.map(({ bookingId, ...change }) => [bookingId, change]))
}

const changeColumns = {
  from: bookingStatusChanges.fromStatus,
  to: bookingStatusChanges.toStatus,
  method: bookingStatusChanges.method,
  actor: bookingStatusChanges.actor,
  staffName: staffUsers.name,
  at: bookingStatusChanges.createdAt,
}

const staffOfChange = and(
  eq(staffUsers.tenantId, bookingStatusChanges.tenantId),
  eq(staffUsers.id, bookingStatusChanges.actedByStaffId),
)

/**
 * A past visit a studio's import brought over (docs/md/mindbody-import.md). Its
 * old system never said who marked it or when it was booked, so the import
 * stands in the studio's owner and the session's own start; a booking made here
 * is never dated at exactly its session's start, or at its own cancel.
 */
export const isImported = (b: { bookedAt: Date; cancelledAt: Date | null; startsAt: Date }): boolean =>
  b.bookedAt.getTime() === b.startsAt.getTime() || b.bookedAt.getTime() === b.cancelledAt?.getTime()

/** What a booking's own rows say of how it came to its status, for one no change was recorded of. */
export interface StatusEvidence {
  checkIn: { method: 'qr' | 'code' | 'manual'; staffName: string | null; at: Date } | null
  cancellation: { source: CancellationSource; staffName: string | null; at: Date } | null
  /** The credit ledger's No-show, which a booking that spent nothing never has. */
  noShow: { staffName: string | null; at: Date } | null
  /** `isImported`: its marks are stand-ins, and only its cancel says anything. */
  imported: boolean
  /** When its class or session starts. */
  startsAt: Date | null
}

/**
 * How a booking came to `to`, from its other rows; every part null where they do
 * not say. A booking that is only booked has nothing to say.
 */
export function changeFromEvidence(to: BookingStatus, e: StatusEvidence): StatusChange | null {
  const unknown: StatusChange = { from: 'booked', to, method: null, actor: null, staffName: null, at: null }
  if (to === 'booked') return null
  if (to === 'attended') {
    return e.checkIn && !e.imported
      ? { ...unknown, method: e.checkIn.method, actor: 'staff', staffName: e.checkIn.staffName, at: e.checkIn.at }
      : unknown
  }
  if (to === 'no_show') {
    return e.noShow ? { ...unknown, method: 'manual', actor: 'staff', staffName: e.noShow.staffName, at: e.noShow.at } : unknown
  }
  const cancel = e.cancellation
  if (!cancel) return unknown
  const { method, actor } = byCancelSource(cancel.source, null)
  // With no report of when it was cancelled, the import dated it at the start.
  const at = e.imported && cancel.at.getTime() === e.startsAt?.getTime() ? null : cancel.at
  // A staff cancel from before cancels recorded who: when it was is all it says.
  if (actor === 'staff' && cancel.staffName === null) return { ...unknown, at }
  return { ...unknown, method: e.imported ? null : method, actor, staffName: cancel.staffName, at }
}

export interface BookingHistory {
  bookingId: string
  code: string
  seat: 'online' | 'buffer' | 'overbook' | null
  promotedFromWaitlist: boolean
  /** Newest first. */
  changes: StatusChange[]
}

/**
 * One booking's whole history, newest first, with the facts that left the
 * table's row: its booking code, its seat and whether it came off the waitlist.
 * An Instructor reads the sessions they lead and no others.
 */
export async function bookingHistory(
  tenantId: string,
  input: { bookingId: string; staffId: string; source: 'admin' | 'instructor' },
): Promise<BookingHistory> {
  const [bk] = await db
    .select({
      id: bookings.id,
      kind: bookings.kind,
      code: bookings.code,
      seat: bookings.seat,
      bookedAt: bookings.bookedAt,
      bookingSource: bookings.source,
      status: bookingStatusSql('bookings', 'cancellations'),
      classInstructorId: classes.mainInstructorId,
      ptInstructorId: ptSessions.instructorId,
      classStartsAt: classes.startsAt,
      ptStartsAt: ptSessions.startsAt,
      checkInMethod: checkIns.method,
      checkedInAt: checkIns.checkedInAt,
      checkedInBy: sql<string | null>`(select s.name from ${staffUsers} s where s.tenant_id = ${bookings.tenantId} and s.id = ${checkIns.checkedInByStaffId})`,
      cancelSource: cancellations.source,
      cancelledAt: cancellations.cancelledAt,
      cancelledBy: sql<string | null>`(select s.name from ${staffUsers} s where s.tenant_id = ${bookings.tenantId} and s.id = ${cancellations.cancelledByStaffId})`,
      promotedEntryId: waitlistEntries.id,
      promotedBy: waitlistEntries.resolvedBy,
    })
    .from(bookings)
    .leftJoin(classes, and(eq(classes.tenantId, bookings.tenantId), eq(classes.id, bookings.classId)))
    .leftJoin(ptSessions, and(eq(ptSessions.tenantId, bookings.tenantId), eq(ptSessions.id, bookings.ptSessionId)))
    .leftJoin(checkIns, and(eq(checkIns.tenantId, bookings.tenantId), eq(checkIns.bookingId, bookings.id)))
    .leftJoin(cancellations, and(eq(cancellations.tenantId, bookings.tenantId), eq(cancellations.bookingId, bookings.id)))
    .leftJoin(waitlistEntries, and(eq(waitlistEntries.tenantId, bookings.tenantId), eq(waitlistEntries.bookingId, bookings.id)))
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, input.bookingId)))
    .limit(1)
  // A workshop place has no status here, so no history either.
  if (!bk || bk.kind === 'workshop') throw new NotFoundError('booking_not_found')
  if (input.source === 'instructor' && (bk.classInstructorId ?? bk.ptInstructorId) !== input.staffId) {
    throw new ForbiddenError('not_your_session', { message: 'This booking is for a session you are not teaching.' })
  }

  const recorded: StatusChange[] = await db
    .select(changeColumns)
    .from(bookingStatusChanges)
    .leftJoin(staffUsers, staffOfChange)
    .where(and(eq(bookingStatusChanges.tenantId, tenantId), eq(bookingStatusChanges.bookingId, bk.id)))
    .orderBy(asc(bookingStatusChanges.createdAt), asc(bookingStatusChanges.id))

  const ledger = await db
    .select({ cause: creditMovements.cause, actor: creditMovements.actor, staffName: staffUsers.name, at: creditMovements.createdAt })
    .from(creditMovements)
    .leftJoin(
      staffUsers,
      and(eq(staffUsers.tenantId, creditMovements.tenantId), eq(staffUsers.id, creditMovements.actedByStaffId)),
    )
    .where(
      and(
        eq(creditMovements.tenantId, tenantId),
        eq(creditMovements.bookingId, bk.id),
        inArray(creditMovements.cause, ['booked', 'no_show']),
        // A Package change's own, which says who moved the class and not who booked or marked it.
        isNull(creditMovements.note),
      ),
    )
    .orderBy(asc(creditMovements.createdAt), asc(creditMovements.id))

  const first = recorded[0]
  // An imported No-show is the `system`'s in the ledger: nobody here marked it.
  const noShows = ledger.filter(m => m.cause === 'no_show' && m.actor === 'staff' && (!first?.at || m.at <= first.at))
  const startsAt = bk.classStartsAt ?? bk.ptStartsAt
  const imported = startsAt !== null && isImported({ bookedAt: bk.bookedAt, cancelledAt: bk.cancelledAt, startsAt })
  const evidence: StatusEvidence = {
    checkIn: bk.checkInMethod && bk.checkedInAt ? { method: bk.checkInMethod, staffName: bk.checkedInBy, at: bk.checkedInAt } : null,
    cancellation: bk.cancelSource && bk.cancelledAt ? { source: bk.cancelSource, staffName: bk.cancelledBy, at: bk.cancelledAt } : null,
    noShow: noShows.at(-1) ?? null,
    imported,
    startsAt,
  }

  const changes = [...recorded]
  // A change a build from before the table made, rolled back to or still serving
  // as this one started: the status moved on and no row says so.
  const last = recorded.at(-1)
  if (last && last.to !== bk.status) {
    const missed = changeFromEvidence(bk.status, evidence)
    changes.push({ ...(missed ?? { to: bk.status, method: null, actor: null, staffName: null, at: null }), from: last.to })
  }
  // What came before the record began, as far as the booking's other rows say.
  if (first?.from !== null) {
    const before = changeFromEvidence(first?.from ?? bk.status, evidence)
    if (before) changes.unshift(before)
    // Not a credit taken again when staff brought the booking back: that is not who booked it.
    const debit = ledger.find(m => m.cause === 'booked' && (!first?.at || m.at <= first.at))
    const booked: ChangeMaker | null =
      bk.bookingSource === 'classpass' || bk.promotedBy === 'system'
        ? BY_SYSTEM
        : debit?.actor === 'member'
          ? BY_CLIENT
          : debit?.actor === 'staff'
            ? byStaff(null)
            : null
    changes.unshift({
      from: null,
      to: 'booked',
      method: booked?.method ?? null,
      actor: booked?.actor ?? null,
      staffName: booked?.actor === 'staff' ? (debit?.staffName ?? null) : null,
      at: imported ? null : bk.bookedAt,
    })
  }

  return {
    bookingId: bk.id,
    code: bk.code,
    seat: bk.kind === 'class' ? bk.seat : null,
    promotedFromWaitlist: bk.promotedEntryId !== null,
    changes: changes.reverse(),
  }
}

/** One change as the portal reads it. */
export const statusChangeJson = (c: StatusChange | null) =>
  c && {
    from: c.from,
    to: c.to,
    method: c.method,
    by: c.actor,
    staff_name: c.staffName,
    at: c.at?.toISOString() ?? null,
  }
