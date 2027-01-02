import { and, asc, count, desc, eq, exists, gte, inArray, isNull, lte, ne, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '../../db'
import { publicObjectUrl } from '../../lib/r2'
import { clients, staffUsers } from '../../db/schema/identity'
import { classTypes, locations, rooms } from '../../db/schema/catalog'
import { ptRequests, ptRequestSlots, ptSessions } from '../../db/schema/schedule'
import { bookings, cancellations } from '../../db/schema/bookings'
import { clientPackages } from '../../db/schema/packages'
import { creditMovements, purchases } from '../../db/schema/ledger'
import type { CancellationSource, PtRequestOrigin, RefundOutcome } from '../../db/enums'
import {
  pendingRequestEnd,
  summarizeCancellation,
  type CancelActor,
  type CancellationFacts,
  type CancellationRecord,
  type CancellationSummary,
} from '../bookings/cancellation-summary'
import { ptSessionCost } from './cost'

export interface ClientPtRequestView {
  id: string
  /** Preferred class type; both null when the member asked for "any". */
  classTypeId: string | null
  className: string | null
  locationId: string
  locationName: string
  sessionType: '1on1' | '2on1'
  status: string
  /** Is this client the requester (who owns the credit) or the 2on1 partner (read-only)? */
  role: 'requester' | 'partner'
  /** The requester's name. Used by partner cards ("hosted by …"). */
  requesterName: string | null
  message: string | null
  /** Staff's word on a time the member did not propose. Both attendees see it. */
  scheduleNote: string | null
  /** Staff's reason for cancelling. Both attendees see it. */
  cancelNote: string | null
  coClientName: string | null
  createdAt: Date
  /** Null on a manual session's request, which never waits pending. */
  expiresAt: Date | null
  /** `endTime` is null on requests made since members propose start times only. */
  slots: { proposedDate: string; startTime: string; endTime: string | null }[]
  /** Populated once the request is scheduled — the final session details. */
  session: {
    startsAt: Date
    endsAt: Date
    instructorName: string | null
    roomName: string | null
  } | null
  /** This member's own booking on the scheduled session (for QR check-in). */
  booking: { id: string; qrToken: string; code: string; checkInState: string; refundOutcome: RefundOutcome } | null
  /** Cancellation outcome when the request is terminal; null while active/pending. */
  refundOutcome: RefundOutcome | null
  /** How it ended, on a cancelled or expired request or a seat the member left; null while live. */
  cancellation: CancellationSummary | null
  /**
   * Whether cancelling it is this member's to do, the PT window aside: their own
   * live request, or on a manual session the seat they paid for themselves,
   * whichever of the two the request names first (`cancelPtRequest`).
   */
  canCancel: boolean
}

/** A `cancellations` row on a booking of the session, as the summary reads it. */
interface SessionRecord extends CancellationRecord {
  bookingId: string
  clientId: string
}

/**
 * How a cancelled request (or seat) ended, from what its cancel recorded and
 * nothing else, read through the shared `summarizeCancellation`:
 *
 *   - Unscheduled: the request's own fields (`pendingRequestEnd`).
 *   - Scheduled: the `cancellations` row on the member's own booking (a
 *     manual seat's, or the requester's), else the requester's row (what a
 *     2on1 partner reads), else the request's own fields.
 *
 * To a 2on1 partner, the requester's own cancel is the host's.
 */
function ptCancellation(
  r: {
    requesterClientId: string
    status: string
    sessionType: '1on1' | '2on1'
    cancelSource: CancellationSource | null
    resolvedAt: Date | null
    resolvedByStaffId: string | null
    expiresAt: Date | null
  },
  clientId: string,
  role: 'requester' | 'partner',
  refundOutcome: RefundOutcome | null,
  mine: { id: string; cancelledAt: Date | null; creditsUsed: number | null } | null,
  records: SessionRecord[],
): CancellationSummary {
  // The requester's own act, as this reader sees it.
  const requesters: CancelActor = role === 'requester' ? 'member' : 'host'
  const asRead = (by: CancellationFacts['by']) => (by?.actor === 'member' ? { actor: requesters } : by)
  const facts = {
    kind: 'pt' as const,
    refundOutcome,
    creditsUsed: mine?.creditsUsed ?? (role === 'requester' ? ptSessionCost(r.sessionType) : 0),
  }
  if (r.status === 'cancelled_before_scheduled') {
    const { request, by } = pendingRequestEnd({ ...r, staffName: null })
    return summarizeCancellation({ ...facts, bookingCancelledAt: r.resolvedAt, record: null, request, by: asRead(by) })
  }
  const record =
    records.find(c => c.bookingId === mine?.id) ?? records.find(c => c.clientId === r.requesterClientId) ?? null
  // No row: the request's own source, else its resolver, says who.
  const unrecorded: CancellationFacts['by'] =
    r.cancelSource === 'system'
      ? { actor: 'automatic' }
      : (r.cancelSource ? r.cancelSource !== 'client' : !!r.resolvedByStaffId)
        ? { actor: 'studio' }
        : { actor: 'member' }
  return summarizeCancellation({
    ...facts,
    bookingCancelledAt: mine?.cancelledAt ?? r.resolvedAt,
    record,
    by: record
      ? record.source === 'client' && record.clientId !== clientId
        ? { actor: 'host' }
        : undefined
      : asRead(unrecorded),
  })
}

/**
 * The credit movement a request's own cancel or expiry wrote when it gave its
 * debit back: a `pt_returned` on the debited package. It names no booking and
 * no request, so it is matched by time: it is made in the same transaction, so
 * within a minute of `resolved_at`. For an `exists` on a query of `ptRequests`.
 */
const ownReturn = (tenantId: string) =>
  db
    .select({ one: sql`1` })
    .from(creditMovements)
    .where(
      and(
        eq(creditMovements.tenantId, tenantId),
        eq(creditMovements.clientPackageId, ptRequests.debitedClientPackageId),
        eq(creditMovements.clientId, ptRequests.clientId),
        eq(creditMovements.cause, 'pt_returned'),
        isNull(creditMovements.bookingId),
        sql`${creditMovements.delta} > 0`,
        sql`abs(extract(epoch from ${creditMovements.createdAt} - ${ptRequests.resolvedAt})) <= 60`,
      ),
    )

/**
 * A request cancelled after it was scheduled but with no session has no booking
 * to say whether its debit came back. The movement its cancel wrote does
 * (`ownReturn`). None means the package was Voided and took nothing back.
 * Returns the ids of those requests whose credit came back.
 */
async function sessionlessReturns(
  tenantId: string,
  rows: { id: string; status: string; sessionId: string | null }[],
): Promise<Set<string>> {
  const ids = rows.filter(r => r.status === 'cancelled_after_scheduled' && !r.sessionId).map(r => r.id)
  if (ids.length === 0) return new Set()
  const returned = await db
    .select({ id: ptRequests.id })
    .from(ptRequests)
    .where(and(eq(ptRequests.tenantId, tenantId), inArray(ptRequests.id, ids), exists(ownReturn(tenantId))))
  return new Set(returned.map(r => r.id))
}

/** What a request that ended while pending did with the sessions it held, given `withheldPendingReturns`. */
export const pendingRefundOutcome = (withheld: ReadonlySet<string>, requestId: string) =>
  withheld.has(requestId) ? ('n_a' as const) : ('session_returned' as const)

/**
 * The requests cancelled or expired while pending whose sessions did not come
 * back to the member. Any other pending request returns what it held.
 *
 *   - Their package was Voided by then, so the ledger moved nothing
 *     (be/CONTEXT.md § Void). A package Voided after the return took it back
 *     first, and the movement its cancel wrote says so (`ownReturn`).
 *   - It lapsed as its package ended (./request.ts): the sessions are on the
 *     books and no use, and its email does not say they came back either
 *     (./cancel.ts). Read off the package as it stands, so one staff have since
 *     extended did give them back.
 */
export async function withheldPendingReturns(tenantId: string, requestIds: readonly string[]): Promise<Set<string>> {
  if (requestIds.length === 0) return new Set()
  const rows = await db
    .select({ id: ptRequests.id })
    .from(ptRequests)
    .innerJoin(
      clientPackages,
      and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, ptRequests.debitedClientPackageId)),
    )
    .leftJoin(purchases, and(eq(purchases.tenantId, tenantId), eq(purchases.id, clientPackages.purchaseId)))
    .where(
      and(
        eq(ptRequests.tenantId, tenantId),
        inArray(ptRequests.id, [...requestIds]),
        eq(ptRequests.status, 'cancelled_before_scheduled'),
        or(
          and(eq(purchases.status, 'refunded'), notExists(ownReturn(tenantId))),
          // Its expiry, as `pendingRequestEnd` reads one, not somebody's cancel.
          and(
            or(eq(ptRequests.cancelSource, 'system'), isNull(ptRequests.cancelSource)),
            isNull(ptRequests.resolvedByStaffId),
            gte(ptRequests.resolvedAt, ptRequests.expiresAt),
            lte(clientPackages.expiresAt, ptRequests.resolvedAt),
          ),
        ),
      ),
    )
  return new Set(rows.map(r => r.id))
}

export async function listClientPtRequests(
  tenantId: string,
  clientId: string,
): Promise<ClientPtRequestView[]> {
  // Aliased so we can read the requester's name even when `clientId` is the
  // 2on1 partner (and ptRequests.clientId is someone else).
  const requester = alias(clients, 'requester')
  const reqRows = await db
    .select({
      id: ptRequests.id,
      requesterClientId: ptRequests.clientId,
      requesterName: requester.name,
      classTypeId: ptRequests.classTypeId,
      className: classTypes.name,
      locationId: ptRequests.locationId,
      locationName: locations.name,
      sessionType: ptRequests.sessionType,
      status: ptRequests.status,
      origin: ptRequests.origin,
      message: ptRequests.message,
      scheduleNote: ptRequests.scheduleNote,
      cancelNote: ptRequests.cancelNote,
      coClientName: ptRequests.coClientName,
      createdAt: ptRequests.createdAt,
      expiresAt: ptRequests.expiresAt,
      resolvedAt: ptRequests.resolvedAt,
      resolvedByStaffId: ptRequests.resolvedByStaffId,
      cancelSource: ptRequests.cancelSource,
      coClientId: ptRequests.coClientId,
      debitedClientPackageId: ptRequests.debitedClientPackageId,
      sessionId: ptSessions.id,
      sessionStartsAt: ptSessions.startsAt,
      sessionEndsAt: ptSessions.endsAt,
      instructorName: staffUsers.name,
      roomName: rooms.name,
    })
    .from(ptRequests)
    .leftJoin(requester, eq(requester.id, ptRequests.clientId))
    .leftJoin(classTypes, eq(classTypes.id, ptRequests.classTypeId))
    .leftJoin(locations, eq(locations.id, ptRequests.locationId))
    .leftJoin(ptSessions, eq(ptSessions.id, ptRequests.scheduledPtSessionId))
    .leftJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
    .leftJoin(rooms, eq(rooms.id, ptSessions.roomId))
    // Caller is the requester, the 2on1 partner (co_client_id), or held a seat
    // since cancelled: a manual session's request follows who is still booked,
    // so a member who left keeps their seat only through its booking.
    .where(
      and(
        eq(ptRequests.tenantId, tenantId),
        or(
          eq(ptRequests.clientId, clientId),
          eq(ptRequests.coClientId, clientId),
          inArray(
            ptRequests.scheduledPtSessionId,
            db
              .select({ id: bookings.ptSessionId })
              .from(bookings)
              .where(
                and(
                  eq(bookings.tenantId, tenantId),
                  eq(bookings.clientId, clientId),
                  eq(bookings.kind, 'pt'),
                  eq(bookings.state, 'cancelled'),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(desc(ptRequests.createdAt))

  if (reqRows.length === 0) return []

  const ids = reqRows.map(r => r.id)
  const slotRows = await db
    .select()
    .from(ptRequestSlots)
    .where(
      and(eq(ptRequestSlots.tenantId, tenantId), inArray(ptRequestSlots.ptRequestId, ids)),
    )
    .orderBy(asc(ptRequestSlots.proposedDate), asc(ptRequestSlots.startTime))

  const slotsByReq = new Map<string, ClientPtRequestView['slots']>()
  for (const s of slotRows) {
    const list = slotsByReq.get(s.ptRequestId) ?? []
    list.push({ proposedDate: s.proposedDate, startTime: s.startTime, endTime: s.endTime })
    slotsByReq.set(s.ptRequestId, list)
  }

  // This member's booking on each scheduled session (QR/code/check-in for the card).
  const sessionIds = reqRows.map(r => r.sessionId).filter((v): v is string => !!v)
  type MyBooking = {
    id: string
    state: string
    cancelledAt: Date | null
    qrToken: string
    code: string
    checkInState: string
    refundOutcome: RefundOutcome
    creditsUsed: number | null
  }
  const bookingBySession = new Map<string, MyBooking>()
  const recordsBySession = new Map<string, SessionRecord[]>()
  if (sessionIds.length) {
    const bks = await db
      .select({
        id: bookings.id,
        ptSessionId: bookings.ptSessionId,
        state: bookings.state,
        cancelledAt: bookings.cancelledAt,
        qrToken: bookings.qrToken,
        code: bookings.code,
        checkInState: bookings.checkInState,
        refundOutcome: bookings.refundOutcome,
        creditsUsed: bookings.creditsOrSessionsUsed,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.tenantId, tenantId),
          eq(bookings.clientId, clientId),
          inArray(bookings.ptSessionId, sessionIds),
        ),
      )
      .orderBy(asc(bookings.bookedAt), asc(bookings.id))
    for (const { ptSessionId, ...b } of bks) {
      // A member seated again after leaving holds two: the live one is theirs,
      // else the last they held.
      if (ptSessionId && bookingBySession.get(ptSessionId)?.state !== 'confirmed') {
        bookingBySession.set(ptSessionId, b)
      }
    }

    // Every cancellation recorded on the sessions' bookings: who cancelled.
    const records = await db
      .select({
        ptSessionId: bookings.ptSessionId,
        bookingId: cancellations.bookingId,
        clientId: cancellations.clientId,
        source: cancellations.source,
        wasWithinWindow: cancellations.wasWithinWindow,
        wasWithinCap: cancellations.wasWithinCap,
        cancelledAt: cancellations.cancelledAt,
      })
      .from(cancellations)
      .innerJoin(bookings, eq(bookings.id, cancellations.bookingId))
      .where(and(eq(cancellations.tenantId, tenantId), inArray(bookings.ptSessionId, sessionIds)))
    for (const { ptSessionId, ...c } of records) {
      if (ptSessionId) recordsBySession.set(ptSessionId, [...(recordsBySession.get(ptSessionId) ?? []), c])
    }
  }

  const returnedWithoutSession = await sessionlessReturns(tenantId, reqRows)
  const withheld = await withheldPendingReturns(tenantId, ids)

  return reqRows.map(r => {
    // On the request no longer, yet listed: a seat they held, paid for and
    // left. Theirs, as a requester's is: nobody hosted them.
    const seatLeft = r.requesterClientId !== clientId && r.coClientId !== clientId
    const role: 'requester' | 'partner' = r.requesterClientId === clientId || seatLeft ? 'requester' : 'partner'
    const booking = r.sessionId ? bookingBySession.get(r.sessionId) ?? null : null
    // Still named on a request that goes on without them: a manual session keeps
    // its last member as its client, and a member's request its partner. Their
    // own seat is what they read, so it is cancelled, not still to come.
    const seatCancelled = booking?.state === 'cancelled' && (r.status === 'scheduled' || r.status === 'attended')
    const status = seatLeft || seatCancelled ? 'cancelled_after_scheduled' : r.status
    const refundOutcome: RefundOutcome | null =
      status === 'cancelled_before_scheduled'
        ? // The debit was the requester's: a partner had nothing to get back.
          role === 'requester' ? pendingRefundOutcome(withheld, r.id) : 'n_a'
        : status === 'cancelled_after_scheduled'
          ? !r.sessionId && !booking
            ? // No session to hold a booking: what the cancel's own credit movement says.
              role === 'requester' && returnedWithoutSession.has(r.id) ? 'session_returned' : 'n_a'
            : (booking?.refundOutcome ?? (role === 'requester' ? 'forfeited' : 'n_a'))
          : null
    const cancellation =
      status === 'cancelled_before_scheduled' || status === 'cancelled_after_scheduled'
        ? ptCancellation(
            { ...r, status, sessionType: r.sessionType as '1on1' | '2on1' },
            clientId,
            role,
            refundOutcome,
            booking,
            r.sessionId ? (recordsBySession.get(r.sessionId) ?? []) : [],
          )
        : null
    return {
      id: r.id,
      classTypeId: r.classTypeId,
      className: r.classTypeId ? (r.className ?? 'Class') : null,
      locationId: r.locationId,
      locationName: r.locationName ?? 'Studio',
      sessionType: r.sessionType as '1on1' | '2on1',
      status,
      role,
      requesterName: r.requesterName,
      // The requester's private note to the instructor is theirs alone to read
      // back: not the partner's, nor one's who has left the session.
      message: r.requesterClientId === clientId ? r.message : null,
      // Staff's notes are to whoever is on the session, the partner included.
      scheduleNote: r.scheduleNote,
      cancelNote: r.cancelNote,
      coClientName: r.coClientName,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      slots: slotsByReq.get(r.id) ?? [],
      session: r.sessionId
        ? {
            startsAt: r.sessionStartsAt!,
            endsAt: r.sessionEndsAt!,
            instructorName: r.instructorName,
            roomName: r.roomName,
          }
        : null,
      booking,
      refundOutcome,
      cancellation,
      canCancel: (status === 'pending' || status === 'scheduled') && (role === 'requester' || r.origin === 'portal'),
    }
  })
}

// ----------------------------------------------------------------------------
// Admin / instructor triage (hydrated)
// ----------------------------------------------------------------------------

export type PtRequestStatusFilter =
  | 'pending'
  | 'scheduled'
  | 'cancelled_before_scheduled'
  | 'cancelled_after_scheduled'
  | 'attended'

export interface AdminPtRequestView {
  id: string
  status: string
  sessionType: '1on1' | '2on1'
  message: string | null
  /** Staff's note to the member on scheduling a time they did not propose. */
  scheduleNote: string | null
  /** Staff's reason for cancelling, as the member sees it. */
  cancelNote: string | null
  /** `portal` for a manual session staff created, `member` for a member's request. */
  origin: PtRequestOrigin
  createdAt: Date
  /** Null on a manual session's request, which never waits pending. */
  expiresAt: Date | null
  resolvedAt: Date | null
  client: { id: string; name: string; email: string; photo_url: string | null }
  /** Preferred class type; null when the member asked for "any". */
  classType: { id: string; name: string } | null
  location: { id: string; name: string }
  /** Resolved partner for 2on1: a member (with clientId) OR a not-yet-member (clientId null). */
  coClient: { clientId: string | null; name: string | null; email: string | null } | null
  /**
   * The **Bound Instructor** of the package this request was debited from —
   * who the member bought their sessions with. Null means the package is open
   * to any instructor. An admin routes by it; an instructor sees it only on
   * requests they may take, because the queue hides the rest.
   */
  boundInstructor: { id: string; name: string } | null
  /** `endTime` is null on requests made since members propose start times only. */
  slots: { proposedDate: string; startTime: string; endTime: string | null }[]
  /** Populated once scheduled (else null). */
  session: {
    id: string
    startsAt: Date
    endsAt: Date
    instructorName: string | null
    roomName: string | null
  } | null
  /** Requester booking cancellation outcome when terminal; null while active/pending. */
  refundOutcome: RefundOutcome | null
}

/**
 * `staff_users` is joined twice on this query — once for whoever ended up
 * teaching the scheduled session, once for whoever the package is bound to.
 * They are different questions and frequently different people.
 */
const boundInstructor = alias(staffUsers, 'bound_instructor')

function adminSelect() {
  return db
    .select({
      id: ptRequests.id,
      status: ptRequests.status,
      sessionType: ptRequests.sessionType,
      message: ptRequests.message,
      scheduleNote: ptRequests.scheduleNote,
      cancelNote: ptRequests.cancelNote,
      origin: ptRequests.origin,
      createdAt: ptRequests.createdAt,
      expiresAt: ptRequests.expiresAt,
      resolvedAt: ptRequests.resolvedAt,
      clientId: clients.id,
      clientName: clients.name,
      clientEmail: clients.email,
      clientPhotoKey: clients.photoR2Key,
      classTypeId: ptRequests.classTypeId,
      className: classTypes.name,
      locationId: ptRequests.locationId,
      locationName: locations.name,
      coClientId: ptRequests.coClientId,
      coClientNameRaw: ptRequests.coClientName,
      coClientEmailRaw: ptRequests.coClientEmail,
      debitedClientPackageId: ptRequests.debitedClientPackageId,
      sessionId: ptSessions.id,
      sessionStartsAt: ptSessions.startsAt,
      sessionEndsAt: ptSessions.endsAt,
      instructorName: staffUsers.name,
      roomName: rooms.name,
      boundInstructorId: clientPackages.boundInstructorId,
      boundInstructorName: boundInstructor.name,
    })
    .from(ptRequests)
    .innerJoin(clients, eq(clients.id, ptRequests.clientId))
    .leftJoin(classTypes, eq(classTypes.id, ptRequests.classTypeId))
    .leftJoin(locations, eq(locations.id, ptRequests.locationId))
    .leftJoin(ptSessions, eq(ptSessions.id, ptRequests.scheduledPtSessionId))
    // pt_sessions.instructor_id → instructors.staff_user_id, which IS staff_users.id.
    .leftJoin(staffUsers, eq(staffUsers.id, ptSessions.instructorId))
    .leftJoin(rooms, eq(rooms.id, ptSessions.roomId))
    .leftJoin(clientPackages, eq(clientPackages.id, ptRequests.debitedClientPackageId))
    .leftJoin(boundInstructor, eq(boundInstructor.id, clientPackages.boundInstructorId))
}

type AdminRow = Awaited<ReturnType<ReturnType<typeof adminSelect>['where']>>[number]

async function hydrateAdminRows(
  tenantId: string,
  rows: AdminRow[],
): Promise<AdminPtRequestView[]> {
  if (rows.length === 0) return []

  // Resolve existing-member partners to live name/email in one batch.
  const memberPartnerIds = rows.map(r => r.coClientId).filter((v): v is string => !!v)
  const memberById = new Map<string, { name: string; email: string }>()
  if (memberPartnerIds.length) {
    const members = await db
      .select({ id: clients.id, name: clients.name, email: clients.email })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), inArray(clients.id, memberPartnerIds)))
    for (const m of members) memberById.set(m.id, { name: m.name, email: m.email })
  }

  const slotsByReq = new Map<string, AdminPtRequestView['slots']>()
  const slotRows = await db
    .select()
    .from(ptRequestSlots)
    .where(
      and(
        eq(ptRequestSlots.tenantId, tenantId),
        inArray(ptRequestSlots.ptRequestId, rows.map(r => r.id)),
      ),
    )
    .orderBy(asc(ptRequestSlots.proposedDate), asc(ptRequestSlots.startTime))
  for (const s of slotRows) {
    const list = slotsByReq.get(s.ptRequestId) ?? []
    list.push({ proposedDate: s.proposedDate, startTime: s.startTime, endTime: s.endTime })
    slotsByReq.set(s.ptRequestId, list)
  }

  const sessionIds = rows.map(r => r.sessionId).filter((v): v is string => !!v)
  const requesterOutcomeBySession = new Map<string, RefundOutcome>()
  if (sessionIds.length) {
    const bks = await db
      .select({
        ptSessionId: bookings.ptSessionId,
        clientId: bookings.clientId,
        refundOutcome: bookings.refundOutcome,
      })
      .from(bookings)
      .where(and(eq(bookings.tenantId, tenantId), inArray(bookings.ptSessionId, sessionIds)))
    const requesterBySession = new Map(
      rows.filter(r => r.sessionId).map(r => [r.sessionId!, r.clientId]),
    )
    for (const b of bks) {
      if (b.ptSessionId && requesterBySession.get(b.ptSessionId) === b.clientId) {
        requesterOutcomeBySession.set(b.ptSessionId, b.refundOutcome)
      }
    }
  }

  const returnedWithoutSession = await sessionlessReturns(tenantId, rows)
  const withheld = await withheldPendingReturns(
    tenantId,
    rows.map(r => r.id),
  )

  return rows.map(r => {
    let coClient: AdminPtRequestView['coClient'] = null
    if (r.sessionType === '2on1') {
      if (r.coClientId) {
        const m = memberById.get(r.coClientId)
        coClient = { clientId: r.coClientId, name: m?.name ?? null, email: m?.email ?? null }
      } else {
        coClient = { clientId: null, name: r.coClientNameRaw, email: r.coClientEmailRaw }
      }
    }
    return {
      id: r.id,
      status: r.status,
      sessionType: r.sessionType as '1on1' | '2on1',
      message: r.message,
      scheduleNote: r.scheduleNote,
      cancelNote: r.cancelNote,
      origin: r.origin,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      resolvedAt: r.resolvedAt,
      client: { id: r.clientId, name: r.clientName, email: r.clientEmail, photo_url: publicObjectUrl(r.clientPhotoKey) },
      classType: r.classTypeId ? { id: r.classTypeId, name: r.className ?? 'Class' } : null,
      location: { id: r.locationId, name: r.locationName ?? 'Studio' },
      coClient,
      boundInstructor: r.boundInstructorId
        ? { id: r.boundInstructorId, name: r.boundInstructorName || 'Instructor' }
        : null,
      slots: slotsByReq.get(r.id) ?? [],
      session: r.sessionId
        ? {
            id: r.sessionId,
            startsAt: r.sessionStartsAt!,
            endsAt: r.sessionEndsAt!,
            instructorName: r.instructorName,
            roomName: r.roomName,
          }
        : null,
      refundOutcome:
        r.status === 'cancelled_before_scheduled'
          ? pendingRefundOutcome(withheld, r.id)
          : r.status === 'cancelled_after_scheduled'
            ? r.sessionId
              ? requesterOutcomeBySession.get(r.sessionId) ?? 'forfeited'
              : // No session to hold a booking: what the cancel's own credit movement says.
                returnedWithoutSession.has(r.id)
                ? 'session_returned'
                : 'n_a'
            : null,
    }
  })
}

export interface ListPtRequestsForAdminOpts {
  status?: PtRequestStatusFilter
  /** Workspace scoping — restrict to these location ids (admin's granted locations). */
  locationIds?: string[]
  /**
   * The instructor whose queue this is. Hides requests debited from a package
   * bound to somebody else — work they may not pick up, so work they should
   * not be reading a member's private note about. Omit for the admin queue,
   * which sees everything with the binding shown.
   */
  visibleToInstructorId?: string
  /** Soonest to expire first, then oldest, instead of newest first (the order the bell works them in). */
  soonestFirst?: boolean
  /** At most this many rows. */
  limit?: number
}

/** The filter the queue and its count share, so a badge never disagrees with the list behind it. */
function queueConds(tenantId: string, opts: ListPtRequestsForAdminOpts) {
  const conds = [eq(ptRequests.tenantId, tenantId)]
  // `pending` is what the bell counts on every page: written out, it is served
  // by `pt_requests_expires_at_pending_idx` instead of every request ever made.
  if (opts.status === 'pending') conds.push(sql`${ptRequests.status} = 'pending'`)
  else if (opts.status) conds.push(eq(ptRequests.status, opts.status))
  if (opts.locationIds && opts.locationIds.length) {
    conds.push(inArray(ptRequests.locationId, opts.locationIds))
  }
  if (opts.visibleToInstructorId) {
    // Unbound, or bound to them. `IS NULL` covers both the open package and a
    // request with no package to read — neither is somebody else's. Looked up
    // per request: as a join it read every package the studio has sold.
    const boundTo = sql`(select ${clientPackages.boundInstructorId} from ${clientPackages} where ${clientPackages.id} = ${ptRequests.debitedClientPackageId})`
    conds.push(or(isNull(boundTo), eq(boundTo, opts.visibleToInstructorId))!)
  }
  return and(...conds)
}

/** Portal triage queue. Optional status + location-scope filters; newest first. */
export async function listPtRequestsForAdmin(
  tenantId: string,
  opts: ListPtRequestsForAdminOpts = {},
): Promise<AdminPtRequestView[]> {
  const query = adminSelect()
    .where(queueConds(tenantId, opts))
    .orderBy(...(opts.soonestFirst ? [asc(ptRequests.expiresAt), asc(ptRequests.createdAt)] : [desc(ptRequests.createdAt)]))
  const rows = await (opts.limit ? query.limit(opts.limit) : query)
  return hydrateAdminRows(tenantId, rows)
}

/** How many requests `listPtRequestsForAdmin` would return for the same filter: one indexed count, no rows. */
export async function countPtRequestsForAdmin(
  tenantId: string,
  opts: Pick<ListPtRequestsForAdminOpts, 'status' | 'locationIds' | 'visibleToInstructorId'> = {},
): Promise<number> {
  const [row] = await db.select({ n: count() }).from(ptRequests).where(queueConds(tenantId, opts))
  return row?.n ?? 0
}

export async function getPtRequestForAdmin(
  tenantId: string,
  id: string,
): Promise<AdminPtRequestView | null> {
  const rows = await adminSelect()
    .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, id)))
    .limit(1)
  const hydrated = await hydrateAdminRows(tenantId, rows)
  return hydrated[0] ?? null
}

export interface PartnerLookupResult {
  found: boolean
  clientId?: string
  name?: string
}

export async function lookupPartnerByEmail(
  tenantId: string,
  email: string,
  requesterClientId: string,
): Promise<PartnerLookupResult> {
  const [row] = await db
    .select({ id: clients.id, name: clients.name })
    .from(clients)
    .where(
      and(
        // An address registered at another studio is `found: false` here. This
        // endpoint answers "is this person a member?" from a member's own
        // typing, and answering it across the platform would turn it into a
        // directory of everyone on it.
        eq(clients.tenantId, tenantId),
        sql`lower(${clients.email}) = ${email.trim().toLowerCase()}`,
        ne(clients.id, requesterClientId),
      ),
    )
    .limit(1)
  if (!row) return { found: false }
  return { found: true, clientId: row.id, name: row.name }
}
