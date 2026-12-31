/**
 * Corporate request flow (mirrors the PT request flow, simpler).
 *
 * A member pays for a corporate package in fe-client → createCorporateRequest() is
 * called from the Stripe webhook to auto-create ONE pending corporate_requests
 * row. Admin negotiates the details over WhatsApp, then scheduleCorporateRequest()
 * mints a corporate_session (reusing the existing services/corporate/sessions.ts)
 * and flips the request to 'scheduled' — the implicit approval. markAttended /
 * cancel close it out. There is no slot/class-type/partner concept (unlike PT).
 *
 * See docs/md/be-client.md §Corporate and docs/md/be-portal.md §Corporate.
 */
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { publicObjectUrl } from '../../lib/r2'
import { corporateRequests, corporateSessions } from '../../db/schema/schedule'
import { purchases } from '../../db/schema/ledger'
import { corporatePackages } from '../../db/schema/packages'
import { clients, staffUsers } from '../../db/schema/identity'
import { locations } from '../../db/schema/catalog'
import {
  cancelCorporateSession,
  createCorporateSession,
  type CorporateSessionError,
} from './sessions'
import { BadRequestError } from '../../shared/errors'
import { summarizeCancellation, type CancellationLines } from '../bookings/cancellation-summary'

export type CorporateRequestRow = typeof corporateRequests.$inferSelect
export type CorporateRequestStatus = CorporateRequestRow['status']

export interface CorporateRequestSessionDetail {
  id: string
  startsAt: Date
  endsAt: Date
  locationName: string | null
  instructorName: string | null
}

export interface HydratedCorporateRequest {
  id: string
  status: CorporateRequestStatus
  preferredLocation: string | null
  message: string | null
  createdAt: Date
  resolvedAt: Date | null
  /**
   * When it was cancelled; null unless it was. Only the studio cancels one,
   * and resolving it to `cancelled` is when.
   */
  cancelledAt: Date | null
  /** A cancelled request's lines, as the member reads them; null unless cancelled. */
  cancellation: CancellationLines | null
  client: { id: string; name: string; email: string; photo_url: string | null }
  package: { id: string; name: string }
  /** Populated once the request has been scheduled (else null). */
  session: CorporateRequestSessionDetail | null
}

// ----------------------------------------------------------------------------
// Create (auto, on purchase)
// ----------------------------------------------------------------------------

export interface CreateCorporateRequestInput {
  clientId: string
  corporatePackageId: string
  /** The Purchase that paid for it, so a Refund of the Purchase can close it. */
  purchaseId: string
}

/**
 * Create the one pending corporate request a paid corporate package entitles
 * the member to (be-client § Corporate branch). Called from the Stripe
 * webhook once the payment is confirmed — or from checkout for a package with
 * nothing to pay. There is no client form, so no venue and no note: everything
 * is settled over WhatsApp and recorded when the studio schedules it.
 *
 * It does not ask whether the package is still on sale. By the time this runs
 * the member has paid, and refusing the request then would keep their money
 * and give them nothing; checkout is where a package that is not on sale is
 * refused.
 *
 * One per Purchase (`corporate_requests_purchase_unique`): a second payment
 * landing on a Purchase that already made its request, or a second write
 * racing the first, gets the request already made back.
 */
export async function createCorporateRequest(
  tenantId: string,
  input: CreateCorporateRequestInput,
): Promise<{ corporateRequestId: string }> {
  // On the sale as well: the request goes when the member is permanently
  // deleted, and Finance still has to file the sale under the package's Entity.
  await db
    .update(purchases)
    .set({ corporatePackageId: input.corporatePackageId })
    .where(and(eq(purchases.tenantId, tenantId), eq(purchases.id, input.purchaseId)))
  const [row] = await db
    .insert(corporateRequests)
    .values({
      tenantId,
      clientId: input.clientId,
      corporatePackageId: input.corporatePackageId,
      purchaseId: input.purchaseId,
      status: 'pending',
    })
    .onConflictDoNothing({
      target: [corporateRequests.tenantId, corporateRequests.purchaseId],
      where: sql`${corporateRequests.purchaseId} IS NOT NULL`,
    })
    .returning({ id: corporateRequests.id })
  if (row) return { corporateRequestId: row.id }

  const [made] = await db
    .select({ id: corporateRequests.id })
    .from(corporateRequests)
    .where(
      and(
        eq(corporateRequests.tenantId, tenantId),
        eq(corporateRequests.purchaseId, input.purchaseId),
      ),
    )
  return { corporateRequestId: made!.id }
}

/**
 * What a full Refund of a corporate Purchase does to the request it paid for
 * (§14). Called from the refund unwind, so it runs once the money is back.
 *
 * A **pending** request is cancelled: nothing was delivered, and the member
 * reads it as cancelled by the studio. A **scheduled** one is left standing
 * with its session — cancelling a session is the admin's act, and they may
 * still be settling it with the member — and handed back for the unwind to
 * report. Attended and already-cancelled requests are history and untouched,
 * which also makes a second pass a no-op.
 */
export async function closeCorporateRequestsForRefund(
  tenantId: string,
  purchaseId: string,
): Promise<{ cancelled: string[]; scheduled: string[] }> {
  const cancelled = await db
    .update(corporateRequests)
    .set({ status: 'cancelled', resolvedAt: new Date() })
    .where(
      and(
        eq(corporateRequests.tenantId, tenantId),
        eq(corporateRequests.purchaseId, purchaseId),
        eq(corporateRequests.status, 'pending'),
      ),
    )
    .returning({ id: corporateRequests.id })
  const scheduled = await db
    .select({ id: corporateRequests.id })
    .from(corporateRequests)
    .where(
      and(
        eq(corporateRequests.tenantId, tenantId),
        eq(corporateRequests.purchaseId, purchaseId),
        eq(corporateRequests.status, 'scheduled'),
      ),
    )
  return { cancelled: cancelled.map(r => r.id), scheduled: scheduled.map(r => r.id) }
}

// ----------------------------------------------------------------------------
// Read (hydrated)
// ----------------------------------------------------------------------------

function hydratedSelect() {
  return db
    .select({
      id: corporateRequests.id,
      status: corporateRequests.status,
      preferredLocation: corporateRequests.preferredLocation,
      message: corporateRequests.message,
      createdAt: corporateRequests.createdAt,
      resolvedAt: corporateRequests.resolvedAt,
      clientId: clients.id,
      clientName: clients.name,
      clientEmail: clients.email,
      clientPhotoKey: clients.photoR2Key,
      packageId: corporatePackages.id,
      packageName: corporatePackages.name,
      sessionId: corporateSessions.id,
      sessionStartsAt: corporateSessions.startsAt,
      sessionEndsAt: corporateSessions.endsAt,
      sessionLifecycle: corporateSessions.lifecycle,
      locationName: locations.name,
      locationText: corporateSessions.locationText,
      instructorName: staffUsers.name,
    })
    .from(corporateRequests)
    .innerJoin(clients, eq(clients.id, corporateRequests.clientId))
    .innerJoin(corporatePackages, eq(corporatePackages.id, corporateRequests.corporatePackageId))
    .leftJoin(
      corporateSessions,
      eq(corporateSessions.id, corporateRequests.scheduledCorporateSessionId),
    )
    .leftJoin(locations, eq(locations.id, corporateSessions.locationId))
    // main_instructor_id references instructors.staff_user_id, which IS staff_users.id.
    .leftJoin(staffUsers, eq(staffUsers.id, corporateSessions.mainInstructorId))
}

type HydratedRow = Awaited<ReturnType<ReturnType<typeof hydratedSelect>['where']>>[number]

function mapRow(r: HydratedRow): HydratedCorporateRequest {
  const cancelledAt = r.status === 'cancelled' ? r.resolvedAt : null
  return {
    id: r.id,
    status: r.status,
    preferredLocation: r.preferredLocation,
    message: r.message,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
    cancelledAt,
    cancellation:
      r.status === 'cancelled'
        ? summarizeCancellation({
            kind: 'corporate',
            refundOutcome: null,
            creditsUsed: 0,
            bookingCancelledAt: cancelledAt,
            record: null,
            by: { actor: 'studio' },
          }).member
        : null,
    client: { id: r.clientId, name: r.clientName, email: r.clientEmail, photo_url: publicObjectUrl(r.clientPhotoKey) },
    package: { id: r.packageId, name: r.packageName },
    session: r.sessionId
      ? {
          id: r.sessionId,
          startsAt: r.sessionStartsAt!,
          endsAt: r.sessionEndsAt!,
          // Off-site sessions have no studio location row — fall back to the venue text.
          locationName: r.locationName ?? r.locationText,
          instructorName: r.instructorName,
        }
      : null,
  }
}

/** Admin queue. Optional status filter; newest first. */
export async function listCorporateRequests(
  tenantId: string,
  opts: { status?: CorporateRequestStatus } = {},
): Promise<HydratedCorporateRequest[]> {
  const rows = await hydratedSelect()
    .where(
      and(
        eq(corporateRequests.tenantId, tenantId),
        ...(opts.status ? [eq(corporateRequests.status, opts.status)] : []),
      ),
    )
    .orderBy(desc(corporateRequests.createdAt))
  return rows.map(mapRow)
}

export async function getCorporateRequest(
  tenantId: string,
  id: string,
): Promise<HydratedCorporateRequest | null> {
  const rows = await hydratedSelect()
    .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, id)))
    .limit(1)
  return rows[0] ? mapRow(rows[0]) : null
}

/** A single client's own requests (fe-client account page). */
export async function listCorporateRequestsForClient(
  tenantId: string,
  clientId: string,
): Promise<HydratedCorporateRequest[]> {
  const rows = await hydratedSelect()
    .where(
      and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.clientId, clientId)),
    )
    .orderBy(desc(corporateRequests.createdAt))
  return rows.map(mapRow)
}

// ----------------------------------------------------------------------------
// Schedule (admin — the implicit approval)
// ----------------------------------------------------------------------------

export interface ScheduleCorporateRequestInput {
  corporateRequestId: string
  mainInstructorId: string
  supportingInstructorIds: string[]
  // Either a studio location (locationId, optional roomId) OR a free-text off-site
  // venue (locationText). Room is optional even for a studio location.
  locationId?: string | null
  locationText?: string | null
  roomId?: string | null
  startsAt: Date
  endsAt: Date
  actorStaffId: string
}

export type ScheduleCorporateRequestError =
  | CorporateSessionError
  | 'request_not_found'
  | 'not_pending'

export type ScheduleCorporateRequestResult =
  | { ok: true; corporateSessionId: string }
  | { ok: false; error: ScheduleCorporateRequestError }

/**
 * Schedule a pending corporate request. Reuses createCorporateSession() (which
 * runs all room/instructor/package validation), then links the session back to
 * the request and flips it to 'scheduled'. The client_name on the session is
 * derived from the member record — no longer a freeform admin entry.
 */
export async function scheduleCorporateRequest(
  tenantId: string,
  input: ScheduleCorporateRequestInput,
): Promise<ScheduleCorporateRequestResult> {
  const [req] = await db
    .select()
    .from(corporateRequests)
    .where(
      and(
        eq(corporateRequests.tenantId, tenantId),
        eq(corporateRequests.id, input.corporateRequestId),
      ),
    )
    .limit(1)
    // Held, so a refund or an undo of its Purchase can't close it meanwhile.
    .for('update')
  if (!req) return { ok: false, error: 'request_not_found' }
  if (req.status !== 'pending') return { ok: false, error: 'not_pending' }

  const [client] = await db
    .select({ name: clients.name })
    .from(clients)
    .where(and(eq(clients.tenantId, tenantId), eq(clients.id, req.clientId)))
    .limit(1)
  if (!client) return { ok: false, error: 'request_not_found' }

  const result = await createCorporateSession(tenantId, {
    corporatePackageId: req.corporatePackageId,
    clientName: client.name,
    subjectClientId: req.clientId,
    mainInstructorId: input.mainInstructorId,
    supportingInstructorIds: input.supportingInstructorIds,
    locationId: input.locationId,
    locationText: input.locationText,
    roomId: input.roomId,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    createdByStaffId: input.actorStaffId,
  })
  if (!result.ok) return result

  const sessionId = result.session.id
  // Link + flip atomically. Both rows already exist, so the deferred circular FKs
  // are satisfied; the transaction just keeps the two writes consistent.
  await db.transaction(async tx => {
    await tx
      .update(corporateSessions)
      .set({ corporateRequestId: req.id })
      .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, sessionId)))
    await tx
      .update(corporateRequests)
      .set({
        status: 'scheduled',
        scheduledCorporateSessionId: sessionId,
        // The member's request is approved: their app celebrates it once.
        approvalUnseen: true,
        resolvedAt: new Date(),
        resolvedByStaffId: input.actorStaffId,
      })
      .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, req.id)))
  })

  return { ok: true, corporateSessionId: sessionId }
}

// ----------------------------------------------------------------------------
// Cancel / attended
// ----------------------------------------------------------------------------

/**
 * Cancel a corporate request. Pending → just mark cancelled. Scheduled → also
 * cancel the linked corporate_session. Terminal states are a no-op (idempotent).
 */
export async function cancelCorporateRequest(
  tenantId: string,
  id: string,
  actorStaffId: string,
): Promise<CorporateRequestRow | null> {
  return db.transaction(async tx => {
    const [req] = await tx
      .select()
      .from(corporateRequests)
      .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, id)))
      .limit(1)
      // Held before its session, as scheduling holds it, so a schedule under way
      // is waited for and the session it makes is cancelled too.
      .for('update')
    if (!req) return null
    if (req.status === 'cancelled' || req.status === 'attended') return req

    if (req.status === 'scheduled' && req.scheduledCorporateSessionId) {
      await cancelCorporateSession(tenantId, req.scheduledCorporateSessionId, actorStaffId)
    }

    const [row] = await tx
      .update(corporateRequests)
      .set({ status: 'cancelled', resolvedAt: new Date(), resolvedByStaffId: actorStaffId })
      .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, id)))
      .returning()
    return row ?? null
  })
}

/** Mark a scheduled corporate request as delivered. */
export async function markCorporateRequestAttended(
  tenantId: string,
  id: string,
  actorStaffId: string,
): Promise<CorporateRequestRow | null> {
  return db.transaction(async tx => {
    // Held, so a cancel under way is waited for and seen, not overwritten.
    const [req] = await tx
      .select()
      .from(corporateRequests)
      .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, id)))
      .limit(1)
      .for('update')
    if (!req) return null
    if (req.status !== 'scheduled') {
      throw new BadRequestError('corporate_request_not_scheduled')
    }

    const [row] = await tx
      .update(corporateRequests)
      .set({ status: 'attended', resolvedAt: new Date(), resolvedByStaffId: actorStaffId })
      .where(and(eq(corporateRequests.tenantId, tenantId), eq(corporateRequests.id, id)))
      .returning()
    return row ?? null
  })
}
