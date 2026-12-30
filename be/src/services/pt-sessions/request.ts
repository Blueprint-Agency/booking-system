/**
 * Client submits a PT request. Service inserts pt_requests + pt_request_slots
 * and debits 1 session from the chosen PT package (whose session_type must match).
 * A Dormant package stays Dormant: scheduling the request Activates it
 * (be/docs/adr/0011).
 *
 * No approve/decline step in the new flow — admin negotiates on WhatsApp and
 * then directly schedules from the portal (see ./schedule.ts), which is the
 * implicit approval. See docs/md/be-client.md §PT for the full contract.
 */

import { and, eq, isNull, sql } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { clients } from '../../db/schema/identity'
import { classTypes, locations } from '../../db/schema/catalog'
import { clientPackages, ptPackages } from '../../db/schema/packages'
import { ptRequests, ptRequestSlots } from '../../db/schema/schedule'
import { ptBookingConfig } from '../../db/schema/policy'
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { DEFAULT_PT_BOOKING_CONFIG } from '../../db/seed/policy'
import { assertPackageCoversSession, sweepExpired } from '../packages/activation'
import { debitCredits, type Tx } from '../packages/ledger'
import { ptSessionCost } from './cost'
import { daysBetween, instantAt, localDate, plusCalendarDays } from '../../lib/studio-time'
import { now as clockNow } from '../../lib/clock'
import { sendPtRequestSubmittedEmail } from '../notifications/send-pt-request-email'
import { tenantTimezone } from '../tenants/tenants'
import { entitiesMatch } from '../catalog/entity-rules'
import { assertMemberMayBook } from '../clients/booking-ban'
import { assertMayRequestAgain } from '../bookings/change-of-mind'

/** The days after today, on the studio's clock, a member may propose a private session on. */
export interface PtBookingWindow {
  /** Earliest: at least this many days after today. */
  minDays: number
  /** Latest: at most this many days after today. Also how long a request waits pending. */
  maxDays: number
}

/**
 * The studio's Book in advance settings. Every studio is provisioned with a
 * row (`db/seed/policy.ts`); one without reads as what that row would hold.
 */
export async function readPtBookingWindow(tenantId: string): Promise<PtBookingWindow> {
  const [cfg] = await db
    .select({
      minDays: ptBookingConfig.minBookInAdvanceDays,
      maxDays: ptBookingConfig.bookInAdvanceDays,
    })
    .from(ptBookingConfig)
    // One row per tenant, keyed on the tenant rather than a fixed singleton id.
    .where(eq(ptBookingConfig.tenantId, tenantId))
    .limit(1)
  return (
    cfg ?? {
      minDays: DEFAULT_PT_BOOKING_CONFIG.minBookInAdvanceDays,
      maxDays: DEFAULT_PT_BOOKING_CONFIG.bookInAdvanceDays,
    }
  )
}

export interface PtRequestSlotInput {
  /** YYYY-MM-DD (the studio's calendar date). */
  proposedDate: string
  /** HH:mm 24h, a wall-clock time at the studio. */
  startTime: string
  /**
   * HH:mm 24h, local. Retired — members now propose a start time only — but
   * still stored when an older app sends it. Must be after startTime.
   */
  endTime?: string
}

/** Identity for the 2on1 partner. Required when sessionType='2on1', omitted otherwise. */
export type PtRequestPartner =
  | { kind: 'existing'; coClientId: string }
  // Partner isn't a member yet — admin will create their account at scheduling time.
  | { kind: 'new'; name: string; email: string }

export interface PtRequestInput {
  clientId: string
  /** Preferred class type, FK to class_types. Null or absent means "any". */
  classTypeId?: string | null
  /** Studio location the client wants the session at. FK to locations. */
  locationId: string
  sessionType: '1on1' | '2on1'
  /** Source PT package the request is debited from. Must be the requester's. */
  clientPackageId: string
  /** 1..N proposed date/time-frame slots. Admin picks one (or negotiates a new one) when scheduling. */
  slots: PtRequestSlotInput[]
  /** Optional free-form note from the client (preferences, focus areas, injuries). */
  message?: string
  /** Required when sessionType='2on1'. */
  partner?: PtRequestPartner
}

export async function submitPtRequest(
  tenantId: string,
  input: PtRequestInput,
): Promise<{ ptRequestId: string }> {
  await assertMemberMayBook(db, tenantId, input.clientId, clockNow())
  await assertMayRequestAgain(tenantId, input.clientId)
  if (input.slots.length === 0) throw new BadRequestError('no_slots')
  const window = await readPtBookingWindow(tenantId)
  // The studio's Book in advance window, counted in the studio's calendar days
  // from today: no sooner than its minimum, so it has time to arrange the
  // session, and no later than its maximum.
  // The app's clock (lib/clock), like every other rule that turns on "now".
  const timezone = await tenantTimezone(tenantId)
  const today = localDate(timezone, clockNow())
  for (const s of input.slots) {
    const daysAhead = daysBetween(today, s.proposedDate)
    if (daysAhead < window.minDays) {
      throw new AppError(400, 'slot_date_too_soon', { min_book_in_advance_days: window.minDays })
    }
    if (daysAhead > window.maxDays) {
      throw new AppError(400, 'slot_date_too_far', { book_in_advance_days: window.maxDays })
    }
    if (s.endTime !== undefined && s.endTime <= s.startTime) throw new BadRequestError('slot_end_before_start')
  }
  if (input.sessionType === '2on1' && !input.partner) throw new BadRequestError('partner_required')
  if (input.sessionType === '1on1' && input.partner) throw new BadRequestError('partner_not_allowed')

  const submitted = await db.transaction(async tx => {
    // The same clock the window above was read on, so a request's expiry, the
    // expiry sweep and the dates it was allowed agree.
    const now = clockNow()
    // Same as the class path: an ended package reads as ended now, not only
    // once the nightly sweep gets to it.
    await sweepExpired(tx, tenantId, input.clientId, now)
    const [pkg] = await tx
      .select({
        id: clientPackages.id,
        kind: clientPackages.kind,
        active: clientPackages.active,
        expiresAt: clientPackages.expiresAt,
        durationMonths: clientPackages.durationMonths,
        validityDays: clientPackages.validityDays,
        remaining: clientPackages.creditsOrSessionsRemaining,
        sessionType: ptPackages.sessionType,
        entityId: ptPackages.entityId,
      })
      .from(clientPackages)
      .leftJoin(ptPackages, eq(ptPackages.id, clientPackages.sourcePtPackageId))
      .where(
        and(
          eq(clientPackages.tenantId, tenantId),
          eq(clientPackages.id, input.clientPackageId),
          eq(clientPackages.clientId, input.clientId),
        ),
      )
      // Lock only client_packages — Postgres rejects FOR UPDATE on the nullable
      // side of the outer join (pt_packages is read-only metadata here anyway).
      .for('update', { of: clientPackages })
      .limit(1)

    if (!pkg) throw new NotFoundError('client_package_not_found')
    if (pkg.kind !== 'pt') throw new BadRequestError('not_a_pt_package')
    if (pkg.sessionType !== input.sessionType) throw new BadRequestError('session_type_mismatch')

    const classTypeEntityId = await assertOwnReferencesAndReadClassTypeEntity(tx, tenantId, input)
    // The Class Type is in the paying package's Entity (be/CONTEXT.md § Entity).
    // A package or Class Type with no Entity restricts nothing, as before
    // Entities, and a request naming no Class Type has nothing to check. Before
    // anything is debited or written.
    if (!entitiesMatch(pkg.entityId, classTypeEntityId)) {
      throw new ConflictError('class_type_not_in_entity', {
        class_type_id: input.classTypeId,
        client_package_id: pkg.id,
      })
    }

    const notExpired = pkg.expiresAt === null || pkg.expiresAt > now
    if (!pkg.active || !notExpired) throw new ConflictError('package_not_consumable')
    // A proposed slot is a wall-clock time at the studio.
    for (const s of input.slots) {
      assertPackageCoversSession(pkg, instantAt(timezone, s.proposedDate, s.startTime), now, timezone)
    }

    // The member picks which PT package pays, and any number may run at once
    // (be/docs/adr/0010). A Dormant pick stays Dormant: a PT package Activates
    // when staff put its session on the calendar, not when it is asked for
    // (be/docs/adr/0011, ./schedule.ts).

    // 1on1 debits 1 session, 2on1 debits 2 (one per attendee).
    const cost = ptSessionCost(input.sessionType)
    if ((pkg.remaining ?? 0) < cost) throw new ConflictError('insufficient_pt_credit')

    // The request waits as many calendar days as the window reaches ahead, at
    // the same time of day on the studio's clock — but never past the end of the
    // package it holds sessions of: it could no longer be scheduled, and would
    // only keep them until they were no use. A Dormant package has no end yet.
    const windowEnds = plusCalendarDays(timezone, now, window.maxDays)
    const expiresAt = pkg.expiresAt && pkg.expiresAt < windowEnds ? pkg.expiresAt : windowEnds

    // Debit through the credit ledger: it re-derives `active` and writes the
    // credit-movement audit row, so the cancel/expiry refund is reversible to
    // the exact package (backend-architecture §4, parity with classes). It also
    // refuses a package being refunded (`package_refund_in_progress`).
    await debitCredits(tx, {
      tenantId,
      clientId: input.clientId,
      clientPackageId: pkg.id,
      amount: cost,
      reason: 'pt_request_submit',
      cause: 'pt_requested',
      actor: 'member',
    })

    const [req] = await tx
      .insert(ptRequests)
      .values({
        tenantId,
        clientId: input.clientId,
        classTypeId: input.classTypeId ?? null,
        locationId: input.locationId,
        sessionType: input.sessionType,
        coClientId: input.partner?.kind === 'existing' ? input.partner.coClientId : null,
        coClientName: input.partner?.kind === 'new' ? input.partner.name : null,
        coClientEmail: input.partner?.kind === 'new' ? input.partner.email : null,
        message: input.message ?? null,
        expiresAt,
        debitedClientPackageId: pkg.id,
      })
      .returning({ id: ptRequests.id })

    await tx.insert(ptRequestSlots).values(
      input.slots.map(s => ({
        tenantId,
        ptRequestId: req!.id,
        proposedDate: s.proposedDate,
        startTime: s.startTime,
        endTime: s.endTime ?? null,
      })),
    )

    return { ptRequestId: req!.id }
  })
  // Once the request has committed: the requester is told it was received.
  afterCommit(() => sendPtRequestSubmittedEmail(tenantId, submitted.ptRequestId))
  return submitted
}

/**
 * The Location, class type and existing partner a request names are this
 * studio's own. Their foreign keys cannot say so: a reference check skips
 * Row-Level Security, so another studio's id would be stored, and the request
 * would then point across studios. Each is the same 404 a missing id is, so
 * the answer does not tell a member that the id is real somewhere else.
 *
 * And each is still in use (be-client.md §4d step 1): an archived or deleted
 * Location or class type is refused as a missing one is, and the partner must
 * pass `assertPartnerEligible`, the rule linking a partner later applies.
 *
 * Returns the Entity of the class type it has just read, so the caller checks it
 * against the paying package's without a second read: null when no class type is
 * named or the one named has no Entity.
 */
async function assertOwnReferencesAndReadClassTypeEntity(
  tx: Tx,
  tenantId: string,
  input: PtRequestInput,
): Promise<string | null> {
  const [location] = await tx
    .select({ id: locations.id })
    .from(locations)
    .where(
      and(
        eq(locations.tenantId, tenantId),
        eq(locations.id, input.locationId),
        isNull(locations.archivedAt),
        isNull(locations.deletedAt),
      ),
    )
    .limit(1)
  if (!location) throw new NotFoundError('location_not_found')

  let classTypeEntityId: string | null = null
  if (input.classTypeId) {
    const [classType] = await tx
      .select({ id: classTypes.id, entityId: classTypes.entityId })
      .from(classTypes)
      .where(
        and(
          eq(classTypes.tenantId, tenantId),
          eq(classTypes.id, input.classTypeId),
          isNull(classTypes.archivedAt),
          isNull(classTypes.deletedAt),
        ),
      )
      .limit(1)
    if (!classType) throw new NotFoundError('class_type_not_found')
    classTypeEntityId = (classType.entityId as string | null) ?? null
  }

  if (input.partner?.kind === 'existing') {
    const [partner] = await tx
      .select({ id: clients.id, status: clients.status, deletedAt: clients.deletedAt })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), eq(clients.id, input.partner.coClientId)))
      .limit(1)
    if (!partner) throw new NotFoundError('partner_client_not_found')
    assertPartnerEligible(input.clientId, partner)
  }
  return classTypeEntityId
}

/**
 * A 2on1 partner is another member of the studio, and an active one: never
 * the requester, never a suspended or deleted member. One rule for every path
 * that names a partner: submitting a request, linking one later, and changing
 * a session's type.
 */
export function assertPartnerEligible(
  requesterId: string,
  partner: { id: string; status: string; deletedAt: Date | null },
): void {
  if (partner.id === requesterId) throw new BadRequestError('partner_cannot_be_requester')
  if (partner.status !== 'active' || partner.deletedAt) throw new ConflictError('partner_not_active')
}

export async function linkPtRequestPartner(input: {
  tenantId: string
  ptRequestId: string
  coClientId?: string
  email?: string
}): Promise<void> {
  if (!input.coClientId && !input.email?.trim()) throw new BadRequestError('partner_required')

  await db.transaction(async tx => {
    const [req] = await tx
      .select({
        id: ptRequests.id,
        clientId: ptRequests.clientId,
        sessionType: ptRequests.sessionType,
        status: ptRequests.status,
        coClientId: ptRequests.coClientId,
      })
      .from(ptRequests)
      .where(and(eq(ptRequests.tenantId, input.tenantId), eq(ptRequests.id, input.ptRequestId)))
      .for('update')
      .limit(1)

    if (!req) throw new NotFoundError('pt_request_not_found')
    if (req.status !== 'pending') throw new ConflictError('pt_request_not_pending')
    if (req.sessionType !== '2on1') throw new BadRequestError('not_a_2on1_request')
    if (req.coClientId) throw new ConflictError('partner_already_linked')

    const [partner] = await tx
      .select({ id: clients.id, status: clients.status, deletedAt: clients.deletedAt })
      .from(clients)
      .where(
        and(
          // A partner is a member of THIS studio. Looking one up by email
          // across the platform would confirm that an address is registered
          // somewhere else, and then attach that stranger to the session.
          eq(clients.tenantId, input.tenantId),
          input.coClientId
            ? eq(clients.id, input.coClientId)
            : sql`lower(${clients.email}) = ${input.email!.trim().toLowerCase()}`,
        ),
      )
      .limit(1)
    if (!partner) throw new NotFoundError('partner_client_not_found')
    assertPartnerEligible(req.clientId, partner)

    await tx
      .update(ptRequests)
      .set({
        coClientId: partner.id,
        coClientName: null,
        coClientEmail: null,
      })
      .where(and(eq(ptRequests.tenantId, input.tenantId), eq(ptRequests.id, input.ptRequestId)))
  })
}
