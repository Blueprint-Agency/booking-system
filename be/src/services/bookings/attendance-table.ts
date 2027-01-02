/**
 * The attendance table: every booking of a class or private session, each with
 * its Status, who last changed it, what staff may change it to, the package that
 * paid and the member's visits. One read behind the Attendance page
 * (`./check-in.ts`) and the class page (`services/schedule/detail.ts`), so the
 * two show one table.
 *
 * A fixed number of queries however many sessions and members it covers.
 */
import { and, asc, count, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db'
import { anyOf } from '../../db/any-of'
import type { BookingSeat, BookingSource, ClientPackageKind } from '../../db/enums'
import { bookings, cancellations, checkIns, waitlistEntries } from '../../db/schema/bookings'
import { clients, staffUsers } from '../../db/schema/identity'
import { creditMovements, purchases } from '../../db/schema/ledger'
import { classPackages, clientPackages, ptPackages } from '../../db/schema/packages'
import { publicObjectUrl } from '../../lib/r2'
import { cancellationRecord, summarizeCancellation, type CancellationSummary } from './cancellation-summary'
import { packageEndedBy } from './refund-outcome'
import {
  rosterContact,
  rosterContactColumns,
  rosterPackage,
  rosterPackageColumns,
  rosterPackageJoins,
  type RosterContact,
  type RosterPackage,
} from './roster-member'
import { isBlocked } from '../clients/blocked'
import { packageHolds } from '../packages/ledger'
import { EMPTY_SEATS, seatFor, type SeatCapacities, type SeatCounts } from './seats'
import {
  bookingStatusSql,
  cancelledOnClassPassSql,
  creditsBeforeSql,
  isLive,
  statusOptions,
  type BookingStatus,
  type StatusChoice,
} from './status'
import { changeFromEvidence, isImported, latestChanges, type StatusChange } from './status-history'

/** A class or private session whose bookings are read, with what their Status rules need. */
export interface RosterSession {
  kind: 'class' | 'pt'
  id: string
  startsAt: Date
  attendanceOpensAt: Date
  /** Not cancelled. */
  active: boolean
  /** The class's places; null on a private session, whose place is never taken again here. */
  capacities: SeatCapacities | null
}

/** One booking, as any attendance read needs it. */
export interface RosterBooking {
  bookingId: string
  clientId: string
  name: string
  photoUrl: string | null
  /** How to reach them. Null for an Instructor, who is not given it. */
  contact: RosterContact | null
  code: string
  bookedAt: Date
  state: 'confirmed' | 'cancelled' | 'no_show'
  checkInState: 'pending' | 'attended' | 'no_show' | 'n_a'
  /** How and when they were marked attended; null when they are not, or no check-in says. */
  method: 'qr' | 'code' | 'manual' | null
  checkedInAt: Date | null
  /** The seat a class booking holds (spec-waitlist.md §2); null on a private session. */
  seat: BookingSeat | null
  promotedFromWaitlist: boolean
  /** `classpass` for a ClassPass booking, which ClassPass paid for. */
  bookingSource: BookingSource
  creditsUsed: number | null
  packageKind: ClientPackageKind | null
  /** The catalogue name of the class package that paid. */
  classPackageName: string | null
  /** The package that paid, as it stands now; null when none did. */
  package: RosterPackage | null
  /** On a 2-on-1, the member whose package paid for this seat too. */
  coveredBy: string | null
  /** The studio changed the class's start under it. */
  classMoved: boolean
  status: BookingStatus
  /** What its status may be changed to. */
  options: StatusChoice[]
  /** How it came to its status; null while it is only booked. */
  change: StatusChange | null
  /** Classes and private sessions the member has ever attended here, imported ones included. */
  visits: number
  /** How and why it was cancelled; null on one that was not. */
  cancellation: CancellationSummary | null
}

/**
 * Every booking of these sessions, by session id, each list in name order.
 * `mayCancel` is whether the reader may cancel a booking (Manage rosters), and
 * `withContact` whether they are given members' phones and emails (Admins).
 */
export async function readRosterBookings(
  tenantId: string,
  sessions: readonly RosterSession[],
  opts: { now: Date; timezone: string; mayCancel: boolean; withContact: boolean },
): Promise<Map<string, RosterBooking[]>> {
  const bySession = new Map<string, RosterBooking[]>(sessions.map(s => [s.id, []]))
  const idsOf = (kind: RosterSession['kind']) => sessions.filter(s => s.kind === kind).map(s => s.id)
  const [classIds, ptIds] = [idsOf('class'), idsOf('pt')]
  if (sessions.length === 0) return bySession

  const markedBy = alias(staffUsers, 'marked_by')
  const cancelledBy = alias(staffUsers, 'cancelled_by')
  const rows = await db
    .select({
      bookingId: bookings.id,
      classId: bookings.classId,
      ptSessionId: bookings.ptSessionId,
      clientId: bookings.clientId,
      name: clients.name,
      photoKey: clients.photoR2Key,
      contact: rosterContactColumns,
      code: bookings.code,
      bookedAt: bookings.bookedAt,
      state: bookings.state,
      checkInState: bookings.checkInState,
      seat: bookings.seat,
      bookingSource: bookings.source,
      creditsUsed: bookings.creditsOrSessionsUsed,
      refundOutcome: bookings.refundOutcome,
      bookingCancelledAt: bookings.cancelledAt,
      classMovedAt: bookings.classMovedAt,
      status: bookingStatusSql('bookings', 'cancellations'),
      creditsBefore: creditsBeforeSql('bookings'),
      cancelledOnClassPass: cancelledOnClassPassSql('bookings', 'cancellations'),
      member: { deletedAt: clients.deletedAt, status: clients.status },
      clientPackageId: bookings.clientPackageId,
      package: rosterPackageColumns,
      method: checkIns.method,
      checkedInAt: checkIns.checkedInAt,
      markedByName: markedBy.name,
      source: cancellations.source,
      wasWithinWindow: cancellations.wasWithinWindow,
      wasWithinCap: cancellations.wasWithinCap,
      lateCancel: cancellations.lateCancel,
      cancelledAt: cancellations.cancelledAt,
      staffName: cancelledBy.name,
      promotedEntryId: waitlistEntries.id,
    })
    .from(bookings)
    .innerJoin(clients, and(eq(clients.tenantId, bookings.tenantId), eq(clients.id, bookings.clientId)))
    .leftJoin(clientPackages, rosterPackageJoins.clientPackages)
    .leftJoin(classPackages, rosterPackageJoins.classPackages)
    .leftJoin(ptPackages, rosterPackageJoins.ptPackages)
    .leftJoin(purchases, rosterPackageJoins.purchases)
    .leftJoin(checkIns, and(eq(checkIns.tenantId, bookings.tenantId), eq(checkIns.bookingId, bookings.id)))
    .leftJoin(markedBy, and(eq(markedBy.tenantId, bookings.tenantId), eq(markedBy.id, checkIns.checkedInByStaffId)))
    .leftJoin(cancellations, and(eq(cancellations.tenantId, bookings.tenantId), eq(cancellations.bookingId, bookings.id)))
    .leftJoin(
      cancelledBy,
      and(eq(cancelledBy.tenantId, bookings.tenantId), eq(cancelledBy.id, cancellations.cancelledByStaffId)),
    )
    .leftJoin(
      waitlistEntries,
      and(eq(waitlistEntries.tenantId, bookings.tenantId), eq(waitlistEntries.bookingId, bookings.id)),
    )
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        or(
          classIds.length ? inArray(bookings.classId, classIds) : undefined,
          ptIds.length ? inArray(bookings.ptSessionId, ptIds) : undefined,
        ),
      ),
    )
    .orderBy(asc(clients.name), asc(bookings.bookedAt))
  if (rows.length === 0) return bySession

  const visits = await visitsOf(tenantId, [...new Set(rows.map(r => r.clientId))])
  const recorded = await latestChanges(tenantId, rows.map(r => r.bookingId))
  const noShows = await ledgerNoShows(
    tenantId,
    rows.filter(r => r.status === 'no_show' && recorded.get(r.bookingId)?.to !== 'no_show').map(r => r.bookingId),
  )
  // Only a cancelled booking's credit is ever taken again.
  const holds = await packageHolds(
    db,
    tenantId,
    [...new Set(rows.flatMap(r => (!isLive(r.status) && r.clientPackageId ? [r.clientPackageId] : [])))],
  )
  const liveOn = new Map<string, (typeof rows)[number]>()
  const seatsUsed = new Map<string, SeatCounts>()
  for (const r of rows) {
    if (!r.classId || !isLive(r.status)) continue
    liveOn.set(`${r.classId}:${r.clientId}`, r)
    const used = seatsUsed.get(r.classId) ?? { ...EMPTY_SEATS }
    used[`${r.seat}Used`] += 1
    used.attending += 1
    seatsUsed.set(r.classId, used)
  }
  const isFull = (s: RosterSession) =>
    s.capacities !== null && !seatFor(seatsUsed.get(s.id) ?? EMPTY_SEATS, s.capacities, 'instructor', false).ok
  const sessionOf = new Map(sessions.map(s => [s.id, s]))

  for (const r of rows) {
    const session = sessionOf.get((r.classId ?? r.ptSessionId)!)!
    const pkg = rosterPackage(r.package, opts.timezone, opts.now)
    const latest = recorded.get(r.bookingId)
    const record = cancellationRecord(r)
    const other = r.classId && !isLive(r.status) ? liveOn.get(`${r.classId}:${r.clientId}`) : undefined
    bySession.get(session.id)!.push({
      bookingId: r.bookingId,
      clientId: r.clientId,
      name: r.name,
      photoUrl: publicObjectUrl(r.photoKey),
      contact: opts.withContact ? rosterContact(r.contact) : null,
      code: r.code,
      bookedAt: r.bookedAt,
      state: r.state,
      checkInState: r.checkInState,
      method: r.method,
      checkedInAt: r.checkedInAt,
      seat: r.classId ? r.seat : null,
      promotedFromWaitlist: r.promotedEntryId !== null,
      bookingSource: r.bookingSource,
      creditsUsed: r.creditsUsed,
      packageKind: r.package.kind,
      classPackageName: r.package.classPackageName,
      package: pkg,
      coveredBy:
        r.ptSessionId && r.package.kind === null
          ? (rows.find(o => o.ptSessionId === r.ptSessionId && o.state !== 'cancelled' && o.package.kind !== null)?.name ?? null)
          : null,
      classMoved: r.classMovedAt !== null,
      status: r.status,
      options: statusOptions(
        {
          status: r.status,
          kind: session.kind,
          source: r.bookingSource,
          sessionActive: session.active,
          startsAt: session.startsAt,
          attendanceOpensAt: session.attendanceOpensAt,
          creditsUsed: r.creditsUsed ?? 0,
          creditReturned: r.refundOutcome === 'credit_returned',
          creditsBefore: r.creditsBefore,
          package: pkg && {
            voided: pkg.voided,
            expiresAt: pkg.expiresAt,
            remaining: pkg.remaining,
            onHold: holds.has(r.clientPackageId!),
          },
          cancelledOnClassPass: r.cancelledOnClassPass,
          memberBlocked: isBlocked(r.member),
          classFull: isFull(session),
          otherBooking: other ? { id: other.bookingId, code: other.code, status: other.status } : null,
        },
        opts,
      ),
      // The record's last word, while it is about the status the booking has.
      change:
        latest?.to === r.status
          ? latest
          : changeFromEvidence(r.status, {
              checkIn: r.method && r.checkedInAt ? { method: r.method, staffName: r.markedByName, at: r.checkedInAt } : null,
              cancellation: record && { source: record.source, staffName: record.staffName ?? null, at: record.cancelledAt },
              noShow: noShows.get(r.bookingId) ?? null,
              imported: isImported({ bookedAt: r.bookedAt, cancelledAt: r.bookingCancelledAt, startsAt: session.startsAt }),
              startsAt: session.startsAt,
            }),
      visits: visits.get(r.clientId) ?? 0,
      cancellation:
        r.state === 'cancelled'
          ? summarizeCancellation({
              kind: session.kind,
              refundOutcome: r.refundOutcome,
              creditsUsed: r.creditsUsed ?? 0,
              packageEnded: session.kind === 'class' && packageEndedBy(r.package.expiresAt, r.bookingCancelledAt),
              bookingCancelledAt: r.bookingCancelledAt,
              record,
            })
          : null,
    })
  }
  return bySession
}

/**
 * How many bookings of each session are still Booked: on one that has started,
 * the members nobody has marked. The table's `totals.booked`, counted in one
 * query for a timetable that needs no rows.
 */
export async function bookedBySession(
  tenantId: string,
  kind: RosterSession['kind'],
  sessionIds: string[],
): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map()
  const on = kind === 'class' ? bookings.classId : bookings.ptSessionId
  const rows = await db
    .select({ id: on, n: count() })
    .from(bookings)
    .leftJoin(cancellations, and(eq(cancellations.tenantId, bookings.tenantId), eq(cancellations.bookingId, bookings.id)))
    .where(and(eq(bookings.tenantId, tenantId), anyOf(on, sessionIds), sql`${bookingStatusSql('bookings', 'cancellations')} = 'booked'`))
    .groupBy(on)
  return new Map(rows.map(r => [r.id!, Number(r.n)]))
}

/** Classes and private sessions each member has attended. A workshop is not a visit here, as on My practice. */
async function visitsOf(tenantId: string, clientIds: string[]): Promise<Map<string, number>> {
  const rows = await db
    .select({ clientId: bookings.clientId, n: count() })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        inArray(bookings.clientId, clientIds),
        eq(bookings.checkInState, 'attended'),
        inArray(bookings.kind, ['class', 'pt']),
      ),
    )
    .groupBy(bookings.clientId)
  return new Map(rows.map(r => [r.clientId, Number(r.n)]))
}

/** Who marked each No-show made before changes were recorded, as the credit ledger has it. */
async function ledgerNoShows(
  tenantId: string,
  bookingIds: string[],
): Promise<Map<string, { staffName: string | null; at: Date }>> {
  if (bookingIds.length === 0) return new Map()
  const rows = await db
    .selectDistinctOn([creditMovements.bookingId], {
      bookingId: creditMovements.bookingId,
      staffName: staffUsers.name,
      at: creditMovements.createdAt,
    })
    .from(creditMovements)
    .leftJoin(
      staffUsers,
      and(eq(staffUsers.tenantId, creditMovements.tenantId), eq(staffUsers.id, creditMovements.actedByStaffId)),
    )
    .where(
      and(
        eq(creditMovements.tenantId, tenantId),
        inArray(creditMovements.bookingId, bookingIds),
        eq(creditMovements.cause, 'no_show'),
        // An imported one is the `system`'s: nobody here marked it.
        eq(creditMovements.actor, 'staff'),
        // Nor one a Package change wrote: it names who moved the class.
        isNull(creditMovements.note),
      ),
    )
    .orderBy(creditMovements.bookingId, sql`${creditMovements.createdAt} desc`)
  return new Map(rows.map(r => [r.bookingId!, { staffName: r.staffName, at: r.at }]))
}

/* ── The table ─────────────────────────────────────────────────────── */

export interface AttendanceTable {
  /** How many rows hold each status. Together they are every row. */
  totals: { booked: number; attended: number; noShow: number; lateCancel: number }
  /** One row per member, in name order, the Late cancels last. */
  rows: RosterBooking[]
  /**
   * What is listed under the table: every Cancelled booking, and an older Late
   * cancel of a member who has another row. Newest cancellation first.
   */
  cancelled: RosterBooking[]
}

const cancelledLast = (b: RosterBooking) => b.cancellation?.cancelledAt?.getTime() ?? 0

/**
 * A session's bookings as its table: one row per member. A booking they still
 * hold is their row; with none, their latest Late cancel is. The rest are listed
 * under the table.
 */
export function attendanceTable(all: readonly RosterBooking[]): AttendanceTable {
  const held = all.filter(b => b.status !== 'late_cancel' && b.status !== 'cancelled')
  const newestFirst = all.filter(b => b.status === 'late_cancel' || b.status === 'cancelled').sort((a, b) => cancelledLast(b) - cancelledLast(a))
  const shown = new Set(held.map(b => b.clientId))
  const late: RosterBooking[] = []
  for (const b of newestFirst) {
    if (b.status !== 'late_cancel' || shown.has(b.clientId)) continue
    shown.add(b.clientId)
    late.push(b)
  }
  late.sort((a, b) => a.name.localeCompare(b.name))
  const having = (status: BookingStatus) => held.filter(b => b.status === status).length
  return {
    totals: { booked: having('booked'), attended: having('attended'), noShow: having('no_show'), lateCancel: late.length },
    rows: [...held, ...late],
    cancelled: newestFirst.filter(b => !late.includes(b)),
  }
}
