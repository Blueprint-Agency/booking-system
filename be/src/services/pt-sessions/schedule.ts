/**
 * Schedule a pending PT request (admin or instructor — the implicit "approval").
 *
 * Creates the pt_sessions row, the pt_session_clients join (requester + 2on1
 * partner), per-client bookings with QR/codes, flips pt_requests.status to
 * 'scheduled' and stamps scheduled_pt_session_id — all in one transaction.
 *
 * Credit accounting already happened at submit (services/pt-sessions/request.ts);
 * this path does NOT touch package balances — it only records `credits_or_sessions_used`
 * on each booking for audit. Refunds flow exclusively through cancel.ts. It does
 * Activate the debited package if the request left it Dormant (be/docs/adr/0011).
 *
 * If the request used a "new" 2on1 partner (name + email only, not yet a member),
 * the admin must first create the partner's client record and back-fill
 * co_client_id; this service refuses to schedule until that's populated.
 *
 * See docs/md/be-portal.md §3c for the full contract.
 */
import { and, eq, inArray, ne } from 'drizzle-orm'
import { afterCommit, db } from '../../db'
import { sendPtSessionApprovedEmail } from '../notifications/send-pt-request-email'
import { sendPtSessionEditedEmails } from '../notifications/send-notices'
import { recordSessionAssigned } from '../attention/session-assigned'
import { ptRequests, ptSessionClients, ptSessions } from '../../db/schema/schedule'
import { bookings } from '../../db/schema/bookings'
import { clients } from '../../db/schema/identity'
import { clientPackages } from '../../db/schema/packages'
import { debitCredits, isVoided, lockPackages, refundCredits, refuseIfOnHold, type Tx } from '../packages/ledger'
import { activateOnSchedule, assertPackageCoversSession } from '../packages/activation'
import { now as clockNow } from '../../lib/clock'
import { tenantTimezone } from '../tenants/tenants'
import { resetEarlyCheckIns } from '../bookings/check-in'
import { generateBookingCodes } from '../bookings/qr'
import { assertMemberFree, lockMemberTime } from '../bookings/member-time'
import { byStaff, recordBooked, recordStatusChange } from '../bookings/status-history'
import { assertRoomInLocation } from '../schedule/room-conflicts'
import { assertAvailable, eventSubjects, plannedInstructorIds, stillOn } from '../schedule/occupancy'
import {
  ensureInstructors,
  replaceRoster,
  type OnPay,
  type RosterAssignment,
  type RosterPatch,
} from '../schedule/roster'
import { planPtTypeChange, ptSessionCost } from './cost'
import { retypeManualSessionInTx } from './manual'
import { refuseTypeChangeOnceStarted, startAlreadyPast } from './started'
import { blockedMember } from '../clients/blocked'
import { maySchedulePtRequest } from './binding'
import { assertPartnerEligible } from './request'
import { ptSubject, readInstructors, recordSessionChanged } from '../attention/session-updates'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'

export interface SchedulePtRequestInput {
  ptRequestId: string
  /** Admin-assigned instructor — chosen at scheduling, not requested by client. */
  instructorId: string
  locationId: string
  /** Room the session runs in. Must belong to locationId and be clash-free. */
  roomId: string
  /** Final agreed start/end (timezone-aware). Need not match any proposed slot. */
  startsAt: Date
  endsAt: Date
  /**
   * Gross pay to the instructor for this session, in SGD. null = Unpriced.
   * Nullable for the same reason as `CreateClassInput.instructorPaySgd`: an
   * admin may leave it blank, and an instructor self-scheduling never sees it.
   */
  instructorPaySgd?: number | null
  actorStaffId: string
  /**
   * Whether the actor is scheduling as an admin. Decides the Bound Instructor
   * rule alone (see ./binding.ts) — an admin may place a bound package's
   * session with any instructor, an instructor may only take their own or an
   * unbound one. Required rather than defaulted: a caller who forgets would
   * otherwise be granted or denied the bypass by omission.
   */
  actorIsAdmin: boolean
  /**
   * Shown to the member beside their session: the portal offers it when the
   * time chosen is not one the member proposed, to say why. Optional.
   */
  note?: string | null
  /**
   * Staff were shown that a member on the request holds a booking at an
   * overlapping time (`time_clash`) and scheduled it anyway.
   */
  allowClash?: boolean
  /** Staff confirmed the start is in the past (./started.ts). */
  allowPast?: boolean
}

export type SchedulePtRequestError =
  | 'request_not_found'
  | 'not_pending'
  | 'partner_account_required'
  | 'bad_time_range'
  | 'pt_request_bound_to_other_instructor'
// Room / instructor clashes are NOT in here: they throw
// ConflictError('schedule_conflict') from the occupancy module, the same 409
// every other scheduling path returns. See services/schedule/occupancy.ts.

export type SchedulePtRequestResult =
  | { ok: true; ptSessionId: string }
  | { ok: false; error: SchedulePtRequestError }

/**
 * The Bound Instructor of the package a request was debited from — the one
 * input the may-schedule rule needs from the database. Null when the package
 * is open, and null when there is no package to read, which is the same answer
 * the rule wants: nothing to be bound to.
 */
async function boundInstructorFor(
  tenantId: string,
  clientPackageId: string,
): Promise<string | null> {
  const [pkg] = await db
    .select({ boundInstructorId: clientPackages.boundInstructorId })
    .from(clientPackages)
    .where(and(eq(clientPackages.tenantId, tenantId), eq(clientPackages.id, clientPackageId)))
    .limit(1)
  return pkg?.boundInstructorId ?? null
}

export async function schedulePtRequest(
  tenantId: string,
  input: SchedulePtRequestInput,
): Promise<SchedulePtRequestResult> {
  if (input.endsAt <= input.startsAt) return { ok: false, error: 'bad_time_range' }

  const [req] = await db
    .select()
    .from(ptRequests)
    .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, input.ptRequestId)))
    .limit(1)
  if (!req) return { ok: false, error: 'request_not_found' }
  if (req.status !== 'pending') return { ok: false, error: 'not_pending' }
  // 2on1 needs a real member for the partner before a session can be minted.
  if (req.sessionType === '2on1' && !req.coClientId) {
    return { ok: false, error: 'partner_account_required' }
  }

  // A package sold as sessions with one coach is not one a different
  // instructor may pick up off the queue. The instructor queue already hides
  // these; this is the check a stale screen cannot get past.
  const boundInstructorId = req.debitedClientPackageId
    ? await boundInstructorFor(tenantId, req.debitedClientPackageId)
    : null
  const allowed = maySchedulePtRequest({
    boundInstructorId,
    actorStaffId: input.actorStaffId,
    actorIsAdmin: input.actorIsAdmin,
  })
  if (!allowed.ok) return { ok: false, error: allowed.error }
  const at = clockNow()
  const started = input.startsAt <= at
  if (started && !input.allowPast) throw startAlreadyPast()

  // Room must belong to the location (throws AppError on mismatch — surfaces 4xx).
  await assertRoomInLocation(tenantId, input.roomId, input.locationId)

  const cost = ptSessionCost(req.sessionType)
  const capacityOnline = cost // 1on1 → 1 seat, 2on1 → 2 seats

  const ptSessionId = await db.transaction(async tx => {
    // The request was read above without a lock, so two schedules of one
    // request can both get here. Whichever locks the request first makes the
    // session; the other finds it no longer pending — a 409, not a unique-index 500.
    const [locked] = await tx
      .select({ status: ptRequests.status })
      .from(ptRequests)
      .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, req.id)))
      .for('update')
      .limit(1)
    if (locked?.status !== 'pending') return null
    await assertNobodyBlocked(tx, tenantId, [req.clientId, ...(req.coClientId ? [req.coClientId] : [])])

    await assertAvailable(tx, tenantId, eventSubjects(input.roomId, [input.instructorId]), {
      startsAt: input.startsAt,
      endsAt: input.endsAt,
    })

    // One body, one session at a time: neither member may already be booked
    // for an overlapping time, unless staff were warned and went ahead.
    const attendeeIds = [req.clientId, ...(req.coClientId ? [req.coClientId] : [])]
    await lockMemberTime(tx, tenantId, attendeeIds)
    for (const clientId of attendeeIds) {
      await assertMemberFree(
        tx,
        tenantId,
        clientId,
        { startsAt: input.startsAt, endsAt: input.endsAt },
        { allowClash: input.allowClash ?? false },
      )
    }

    // The session row's own instructor_id FK points at instructors.staff_user_id,
    // so the profile row has to exist before there is a session to hang it on.
    await ensureInstructors(tenantId, [input.instructorId], tx, { forPt: true })
    const [session] = await tx
      .insert(ptSessions)
      .values({
        tenantId,
        ptRequestId: req.id,
        instructorId: input.instructorId,
        locationId: input.locationId,
        roomId: input.roomId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        sessionType: req.sessionType,
        instructorPaySgd:
          input.instructorPaySgd == null ? null : input.instructorPaySgd.toFixed(2),
        capacityOnline,
        lifecycle: 'active',
        scheduledAt: at,
        scheduledByStaffId: input.actorStaffId,
        // Recorded after the fact: no check-in nag (bookings/check-in-nag.ts).
        ...(input.endsAt <= at ? { checkinNagSentAt: at } : {}),
      })
      .returning({ id: ptSessions.id })
    const sessionId = session!.id

    // Attendee roster: requester (+ partner for 2on1).
    const clientIds = [req.clientId, ...(req.coClientId ? [req.coClientId] : [])]
    await tx
      .insert(ptSessionClients)
      .values(clientIds.map(clientId => ({ tenantId, ptSessionId: sessionId, clientId })))

    // One confirmed booking per attendee. The debit already happened at submit.
    // The requester's booking carries the source package AND the FULL cost (2 for
    // a 2on1) — services/bookings/cancel.ts refunds `credits_or_sessions_used`
    // from `client_package_id`, so recording 1 there made a per-booking cancel
    // return half of what cancel.ts:cancelPtRequest returns. The partner's seat
    // is covered by the requester, hence 0 and no package.
    for (const clientId of clientIds) {
      const { qrToken, code } = generateBookingCodes()
      const [seat] = await tx
        .insert(bookings)
        .values({
          tenantId,
          clientId,
          kind: 'pt',
          ptSessionId: sessionId,
          clientPackageId: clientId === req.clientId ? req.debitedClientPackageId : null,
          state: 'confirmed',
          creditsOrSessionsUsed: clientId === req.clientId ? cost : 0,
          qrToken,
          code,
        })
        .returning({ id: bookings.id })
      await recordBooked(tx, tenantId, seat!.id, byStaff(input.actorStaffId))
    }

    if (req.debitedClientPackageId) {
      // Held first, then judged: a Refund's Void holds the package while it ends
      // it, so a schedule that waited for it finds the package Voided and the
      // whole schedule rolls back. A refunded package is never Activated, nor
      // put on the calendar for a member who has their money back.
      await lockPackages(tx, tenantId, { packageIds: [req.debitedClientPackageId] })
      if (await isVoided(tx, tenantId, req.debitedClientPackageId)) {
        throw new ConflictError('package_voided', {
          message: "This member's package has been refunded, so this request can't be scheduled. Cancel the request instead.",
        })
      }
      // Nor while the money is still on its way back: the session would be
      // cancelled the moment it lands. Nor while their bank may be taking it back.
      await refuseIfOnHold(tx, tenantId, req.debitedClientPackageId, {
        package_refund_in_progress: "This member's package is being refunded, so this request can't be scheduled.",
        package_payment_disputed:
          "The payment for this member's package is being disputed, so this request can't be scheduled yet.",
      })
      await activateOnSchedule(tx, tenantId, req.debitedClientPackageId, { id: sessionId, startsAt: input.startsAt })
    }

    await tx
      .update(ptRequests)
      .set({
        // Already over, it is what the completion job would make it.
        status: input.endsAt <= at ? 'attended' : 'scheduled',
        scheduledPtSessionId: sessionId,
        // The member's request is approved: their app celebrates it once,
        // unless the session has already started.
        approvalUnseen: !started,
        scheduleNote: input.note?.trim() || null,
        resolvedAt: new Date(),
        resolvedByStaffId: input.actorStaffId,
      })
      .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, req.id)))

    // Nothing to tell them of one already over.
    if (input.endsAt > at) {
      await recordSessionAssigned(
        tenantId,
        input.actorStaffId,
        { kind: 'pt_session', id: sessionId },
        { main: [input.instructorId] },
        { tx },
      )
    }
    return sessionId
  })
  if (!ptSessionId) return { ok: false, error: 'not_pending' }

  // Scheduling is the request's approval: once it has committed, every member
  // the session booked is told it is confirmed, unless it has already started.
  if (!started) afterCommit(() => sendPtSessionApprovedEmail(tenantId, ptSessionId))

  return { ok: true, ptSessionId }
}

// ============================================================================
// updatePtSession — edit/reschedule a SCHEDULED pt_sessions row. Mirrors
// services/schedule/classes.ts:updateClass (same shape/guards), swapping
// classSupportingInstructors for pt_session_supporting_instructors and the
// class capacity fields for PT's derived capacity_online (session_type → cost).
// ============================================================================

export type PtSessionRow = typeof ptSessions.$inferSelect

/**
 * One supporting instructor as the caller supplies them. Omitting `paySgd`
 * means "leave whatever is recorded alone" — see services/schedule/roster.ts.
 */
export type PtSupportingInstructorPatch = RosterAssignment

export interface UpdatePtSessionInput {
  instructorId?: string
  locationId?: string
  roomId?: string
  startsAt?: Date
  endsAt?: Date
  sessionType?: '1on1' | '2on1'
  /**
   * The partner joining a 1on1 → 2on1 upgrade. Optional only when the request
   * already records a co-client (e.g. re-upgrading after a downgrade); ignored
   * for every other change.
   */
  partnerClientId?: string
  /**
   * A manual session only: the partner's package that pays their seat
   * on an upgrade. Absent, the PT Default payer does.
   */
  partnerClientPackageId?: string
  /** A manual session only: staff said "Add anyway" to the partner's seat warnings. */
  override?: boolean
  /**
   * Staff were shown that someone on the session holds a booking at an
   * overlapping time (`time_clash`) and moved it, or added the partner, anyway.
   */
  allowClash?: boolean
  /** Who is making the change — recorded on a manual session's seat movements. */
  actorStaffId: string
  /** undefined = leave unchanged; null = clear; number = set (SGD). */
  instructorPaySgd?: number | null
  /** When provided, REPLACES the full supporting-instructor roster for this session. */
  supportingInstructors?: PtSupportingInstructorPatch[]
  /** Told whose pay the edit changed (`replaceRoster`). */
  onPay?: OnPay
}

/**
 * Switching a scheduled session's type has to move credits, the partner's
 * attendee row, the partner's booking and the request row TOGETHER — the request
 * row because cancel.ts prices its refund off `pt_requests.session_type`.
 *
 * Runs inside the caller's transaction, so a failure anywhere leaves nothing
 * behind. The cost rule and the delta decision come from ./cost.ts; this only
 * writes what the plan says. Refuse-before-apply: every check (balance, partner)
 * runs before the first write.
 */
async function reconcileSessionType(
  tx: Tx,
  tenantId: string,
  args: {
    sessionId: string
    ptRequestId: string
    from: '1on1' | '2on1'
    to: '1on1' | '2on1'
    /** The session's start: from it, a 2on1 can no longer be changed to 1on1. */
    startsAt: Date
    partnerClientId?: string
    actorStaffId: string
  },
): Promise<void> {
  // Returning a session by changing the type is refused as a cancel is, from
  // the start: a member's request session has no end check to hide behind, so
  // this holds days later, after the completion job has marked it attended.
  if (args.to === '1on1') refuseTypeChangeOnceStarted(args.startsAt, clockNow())

  const [req] = await tx
    .select({
      id: ptRequests.id,
      clientId: ptRequests.clientId,
      coClientId: ptRequests.coClientId,
      debitedClientPackageId: ptRequests.debitedClientPackageId,
    })
    .from(ptRequests)
    .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, args.ptRequestId)))
    .for('update')
    .limit(1)
  if (!req) throw new NotFoundError('pt_request_not_found')
  if (!req.debitedClientPackageId) throw new ConflictError('pt_request_not_debited')

  const [pkg] = await tx
    .select({ remaining: clientPackages.creditsOrSessionsRemaining })
    .from(clientPackages)
    .where(
      and(
        eq(clientPackages.tenantId, tenantId),
        eq(clientPackages.id, req.debitedClientPackageId),
        eq(clientPackages.clientId, req.clientId),
      ),
    )
    .for('update')
    .limit(1)
  if (!pkg) throw new NotFoundError('client_package_not_found')

  const plan = planPtTypeChange(args.from, args.to, pkg.remaining)
  // Same error identity the ledger raises for an overdraw — one failure, one code.
  if (plan.refusal) throw new ConflictError(plan.refusal)

  // Resolve (and validate) the partner before anything is written.
  let partnerId: string | null = null
  if (plan.partner === 'add') {
    partnerId = args.partnerClientId ?? req.coClientId
    if (!partnerId) throw new BadRequestError('partner_required')
    const [partner] = await tx
      .select({ id: clients.id, status: clients.status, deletedAt: clients.deletedAt })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), eq(clients.id, partnerId)))
      .limit(1)
    if (!partner) throw new NotFoundError('partner_client_not_found')
    assertPartnerEligible(req.clientId, partner)
  }

  // --- from here on, writes -------------------------------------------------
  if (plan.delta < 0) {
    await debitCredits(tx, {
      tenantId,
      clientId: req.clientId,
      clientPackageId: req.debitedClientPackageId,
      amount: -plan.delta,
      reason: 'pt_type_change_debit',
      cause: 'pt_requested',
      actor: 'staff',
      actedByStaffId: args.actorStaffId,
    })
  } else if (plan.delta > 0) {
    // A Voided package takes nothing back; the ledger finds that out under the
    // package lock and moves nothing.
    await refundCredits(tx, {
      tenantId,
      clientId: req.clientId,
      clientPackageId: req.debitedClientPackageId,
      amount: plan.delta,
      reason: 'pt_type_change_refund',
      cause: 'pt_returned',
      actor: 'staff',
      actedByStaffId: args.actorStaffId,
    })
  }

  if (plan.partner === 'add') {
    await tx
      .insert(ptSessionClients)
      .values({ tenantId, ptSessionId: args.sessionId, clientId: partnerId! })
    const { qrToken, code } = generateBookingCodes()
    const [seat] = await tx
      .insert(bookings)
      .values({
        tenantId,
        clientId: partnerId!,
        kind: 'pt',
        ptSessionId: args.sessionId,
        state: 'confirmed',
        creditsOrSessionsUsed: 0,
        qrToken,
        code,
      })
      .returning({ id: bookings.id })
    await recordBooked(tx, tenantId, seat!.id, byStaff(args.actorStaffId))
  } else if (plan.partner === 'remove') {
    // Anyone on the session who isn't the requester loses their seat. The booking
    // is cancelled rather than deleted, matching cancel.ts (a co-client's seat
    // going away is `n_a` — they never held a credit of their own).
    await tx
      .delete(ptSessionClients)
      .where(
        and(
          eq(ptSessionClients.tenantId, tenantId),
          eq(ptSessionClients.ptSessionId, args.sessionId),
          ne(ptSessionClients.clientId, req.clientId),
        ),
      )
    const partnerSeats = and(
      eq(bookings.tenantId, tenantId),
      eq(bookings.ptSessionId, args.sessionId),
      ne(bookings.clientId, req.clientId),
      eq(bookings.state, 'confirmed'),
    )
    const leaving = await tx.select({ id: bookings.id }).from(bookings).where(partnerSeats).for('update')
    await recordStatusChange(tx, tenantId, leaving.map(b => b.id), 'cancelled', byStaff(args.actorStaffId))
    await tx
      .update(bookings)
      .set({ state: 'cancelled', refundOutcome: 'n_a', checkInState: 'n_a', cancelledAt: new Date() })
      .where(partnerSeats)
  }

  // The request is what cancel.ts reads to price its refund, and what the portal
  // renders as the co-client — both have to follow the session.
  await tx
    .update(ptRequests)
    .set({
      sessionType: args.to,
      coClientId: partnerId,
      coClientName: null,
      coClientEmail: null,
    })
    .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, req.id)))

  // Keep the recorded figure equal to what the package actually paid, so a
  // per-booking cancel returns the same amount the whole-request cancel does.
  await tx
    .update(bookings)
    .set({ creditsOrSessionsUsed: ptSessionCost(args.to) })
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.ptSessionId, args.sessionId),
        eq(bookings.clientId, req.clientId),
        eq(bookings.state, 'confirmed'),
      ),
    )
}

async function assertSeatsCoverStart(tx: Tx, tenantId: string, ptSessionId: string, startsAt: Date): Promise<void> {
  const paying = await tx
    .select({
      kind: clientPackages.kind,
      expiresAt: clientPackages.expiresAt,
      durationMonths: clientPackages.durationMonths,
      validityDays: clientPackages.validityDays,
    })
    .from(bookings)
    .innerJoin(
      clientPackages,
      and(eq(clientPackages.tenantId, bookings.tenantId), eq(clientPackages.id, bookings.clientPackageId)),
    )
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.ptSessionId, ptSessionId), eq(bookings.state, 'confirmed')))
    .orderBy(clientPackages.id)
    .for('update', { of: clientPackages })
  const now = clockNow()
  if (paying.length === 0) return
  const timezone = await tenantTimezone(tenantId)
  for (const pkg of paying) assertPackageCoversSession(pkg, startsAt, now, timezone)
}

/**
 * A held session moved to a time still to come must have nobody marked attended
 * or no-show on it: they would read as having come, or not, to a session that has
 * not happened, and an attended seat can't be cancelled.
 */
async function assertNobodyMarked(tx: Tx, tenantId: string, ptSessionId: string): Promise<void> {
  const seats = await tx
    .select({ state: bookings.state, checkInState: bookings.checkInState })
    .from(bookings)
    .where(
      and(
        eq(bookings.tenantId, tenantId),
        eq(bookings.ptSessionId, ptSessionId),
        inArray(bookings.state, ['confirmed', 'no_show']),
      ),
    )
    .for('update')
  if (!seats.some(s => s.state === 'no_show' || s.checkInState === 'attended')) return
  throw new ConflictError('session_already_marked', {
    message:
      'A member on this session has been marked attended or no-show, so it was held and can’t move to a time still to come. Undo a mistaken mark first, or schedule a new session.',
  })
}

/** Neither the requester nor a partner has been blocked since they asked. */
async function assertNobodyBlocked(tx: Tx, tenantId: string, clientIds: string[]): Promise<void> {
  for (const clientId of clientIds) {
    const blocked = await blockedMember(tx, tenantId, clientId)
    if (blocked) {
      throw new ConflictError('client_blocked', {
        message: `${blocked.name} has been blocked, so this request can't be scheduled. Unblock them first, or cancel the request.`,
      })
    }
  }
}

export async function updatePtSession(
  tenantId: string,
  id: string,
  patch: UpdatePtSessionInput,
): Promise<PtSessionRow> {
  const { row: saved, before } = await db.transaction(async tx => {
    // Locks in the order every PT path takes them (cancelPtRequest, a manual
    // seat), so two edits cannot deadlock: the request, the session, then the
    // room and instructors, then the members, the joining partner among them,
    // before the partner's seat takes its own. The edit is decided on the
    // session as read under its lock, so a second edit sees what the first saved.
    const sessionWhere = and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, id))
    const [peek] = await tx.select({ ptRequestId: ptSessions.ptRequestId }).from(ptSessions).where(sessionWhere).limit(1)
    if (!peek) throw new NotFoundError('pt_session_not_found')
    if (peek.ptRequestId) {
      await tx
        .select({ id: ptRequests.id })
        .from(ptRequests)
        .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, peek.ptRequestId)))
        .for('update')
    }
    const [existing] = await tx.select().from(ptSessions).where(sessionWhere).for('update').limit(1)
    if (!existing) throw new NotFoundError('pt_session_not_found')
    if (existing.lifecycle !== 'active') throw new ConflictError('session_cancelled')
    // Who held a seat before the edit, for the emails it may owe them.
    const seatsBefore = await tx
      .select({ bookingId: bookings.id, clientId: bookings.clientId })
      .from(bookings)
      .where(and(eq(bookings.tenantId, tenantId), eq(bookings.ptSessionId, id), eq(bookings.state, 'confirmed')))

    const newRoomId = patch.roomId ?? existing.roomId
    const newLocationId = patch.locationId ?? existing.locationId
    const newStartsAt = patch.startsAt ?? existing.startsAt
    const newEndsAt = patch.endsAt ?? existing.endsAt

    if (newEndsAt <= newStartsAt) throw new BadRequestError('bad_time_range')

    // A held session's recorded time can be corrected, and one marked held in
    // error moved to when it will be (NTF-74). An upcoming one is never made held
    // by an edit, and one a member was marked on stays held.
    const now = clockNow()
    const started = existing.startsAt <= now
    const movesStart = newStartsAt.getTime() !== existing.startsAt.getTime()
    const movesTime = movesStart || newEndsAt.getTime() !== existing.endsAt.getTime()
    if (!started && movesStart && newStartsAt <= now) throw startAlreadyPast()
    if (started && newStartsAt > now) await assertNobodyMarked(tx, tenantId, id)

    const movesRoom =
      patch.roomId !== undefined ||
      patch.locationId !== undefined ||
      patch.startsAt !== undefined ||
      patch.endsAt !== undefined
    if (movesRoom && newRoomId) await assertRoomInLocation(tenantId, newRoomId, newLocationId)

    // Who is on the session, and what they're paid, belongs to the roster module —
    // including instructor_id and instructor_pay_sgd, which live on this row.
    const touchesMain = patch.instructorId !== undefined || patch.instructorPaySgd !== undefined
    const touchesRoster = touchesMain || patch.supportingInstructors !== undefined

    const rosterPatch: RosterPatch = {
      ...(touchesMain
        ? {
            main: {
              ...(patch.instructorId !== undefined ? { instructorId: patch.instructorId } : {}),
              ...(patch.instructorPaySgd !== undefined ? { paySgd: patch.instructorPaySgd } : {}),
            },
          }
        : {}),
      ...(patch.supportingInstructors !== undefined
        ? { supporting: patch.supportingInstructors }
        : {}),
    }

    // A new roster, or the same roster at a new time, can put someone in two
    // places at once. Ask about whoever the session will END UP with. Not once it
    // has started and keeps its time: who taught it and where is then a fact,
    // whatever the rota or their leave says, as for a class (updateClass).
    const correctsRecord = started && !movesTime
    const movesRoster = touchesRoster || patch.startsAt !== undefined || patch.endsAt !== undefined
    // The portal re-sends the type with every save, so a correction of a 2on1 grows nothing.
    const movesOrGrows = correctsRecord
      ? patch.sessionType === '2on1' && existing.sessionType !== '2on1'
      : patch.startsAt !== undefined || patch.endsAt !== undefined || patch.sessionType === '2on1'
    if (!correctsRecord) {
      await assertAvailable(
        tx,
        tenantId,
        eventSubjects(
          movesRoom ? newRoomId : null,
          movesRoster ? await plannedInstructorIds(tenantId, { kind: 'pt_session', id }, rosterPatch) : [],
        ),
        { startsAt: newStartsAt, endsAt: newEndsAt },
        { kind: 'pt_session', id },
        await stillOn(tenantId, { kind: 'pt_session', id }, movesTime),
      )
    }
    if (movesOrGrows) {
      const seatedNow = await tx
        .select({ clientId: bookings.clientId })
        .from(bookings)
        .where(and(eq(bookings.tenantId, tenantId), eq(bookings.ptSessionId, id), eq(bookings.state, 'confirmed')))
      await lockMemberTime(tx, tenantId, [
        ...seatedNow.map(s => s.clientId),
        ...(patch.partnerClientId ? [patch.partnerClientId] : []),
      ])
    }

    // Credits, attendees, bookings and the type flip all commit or roll back
    // together, decided on the session read under its lock above, so two
    // concurrent retypes can't both see the old type and debit twice.
    if (patch.sessionType !== undefined) {
      const [req] = existing.ptRequestId
        ? await tx
            .select({
              id: ptRequests.id,
              origin: ptRequests.origin,
              status: ptRequests.status,
              clientId: ptRequests.clientId,
              coClientId: ptRequests.coClientId,
            })
            .from(ptRequests)
            .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, existing.ptRequestId)))
            .limit(1)
        : []
      // Setting the type to what it already is is a no-op, not a second debit.
      if (existing.sessionType !== patch.sessionType) {
        // A session whose requester was permanently deleted has no request
        // left to reconcile credits against.
        if (!existing.ptRequestId || !req) throw new ConflictError('pt_requester_deleted')
        if (req.origin === 'portal') {
          // A manual session is paid seat by seat, so the partner joins or
          // leaves on their own package (./manual.ts). Its seat rule judges
          // the binding against the instructor the session ends up with.
          await retypeManualSessionInTx(tx, tenantId, {
            session: {
              id,
              instructorId: patch.instructorId ?? existing.instructorId,
              startsAt: patch.startsAt ?? existing.startsAt,
              endsAt: patch.endsAt ?? existing.endsAt,
            },
            req,
            to: patch.sessionType,
            startedAt: existing.startsAt,
            ...(patch.partnerClientId !== undefined ? { partnerClientId: patch.partnerClientId } : {}),
            partnerClientPackageId: patch.partnerClientPackageId ?? null,
            actorStaffId: patch.actorStaffId,
            override: patch.override === true,
            allowClash: patch.allowClash === true,
          })
        } else {
          await reconcileSessionType(tx, tenantId, {
            sessionId: id,
            ptRequestId: existing.ptRequestId,
            from: existing.sessionType,
            to: patch.sessionType,
            startsAt: existing.startsAt,
            ...(patch.partnerClientId !== undefined ? { partnerClientId: patch.partnerClientId } : {}),
            actorStaffId: patch.actorStaffId,
          })
        }
      }
    }

    // Moved, or joined by a partner: everyone on the session must be free for
    // its time — the same rule as scheduling it, and the same "anyway".
    if (movesOrGrows) {
      const seated = await tx
        .select({ clientId: bookings.clientId })
        .from(bookings)
        .where(and(eq(bookings.tenantId, tenantId), eq(bookings.ptSessionId, id), eq(bookings.state, 'confirmed')))
      const attendeeIds = seated.map(s => s.clientId)
      await lockMemberTime(tx, tenantId, attendeeIds)
      for (const clientId of attendeeIds) {
        await assertMemberFree(
          tx,
          tenantId,
          clientId,
          { startsAt: newStartsAt, endsAt: newEndsAt },
          { exclude: { kind: 'pt', id }, allowClash: patch.allowClash === true },
        )
      }
    }

    if (movesStart) await assertSeatsCoverStart(tx, tenantId, id, newStartsAt)

    const set: Partial<typeof ptSessions.$inferInsert> = {}
    if (patch.locationId !== undefined) set.locationId = patch.locationId
    if (patch.roomId !== undefined) set.roomId = patch.roomId
    if (patch.startsAt !== undefined) set.startsAt = patch.startsAt
    if (patch.endsAt !== undefined) set.endsAt = patch.endsAt
    if (patch.sessionType !== undefined) {
      set.sessionType = patch.sessionType
      // PT capacity is derived from session_type (1on1 → 1 seat, 2on1 → 2), same
      // rule schedulePtRequest applies at creation — no independently-settable
      // capacity_online field for PT, unlike classes.
      set.capacityOnline = ptSessionCost(patch.sessionType)
    }

    // Who ran it before the edit, for the Updates it may owe them.
    const instructorsBefore = await readInstructors(tenantId, 'pt', id)

    let row = existing
    if (Object.keys(set).length) {
      const rows = await tx
        .update(ptSessions)
        .set(set)
        .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, id)))
        .returning()
      if (!rows[0]) throw new ConflictError('pt_session_update_failed')
      row = rows[0]
    }

    // A held one with anybody marked was refused above (`assertNobodyMarked`).
    if (!started && movesStart) {
      await resetEarlyCheckIns(tx, tenantId, { kind: 'pt', id, from: existing.startsAt, to: newStartsAt }, patch.actorStaffId)
    }

    // A note from scheduling explains the time it was scheduled at. Moved to
    // another start, the note no longer describes the session, so it goes
    // rather than tell the member something that is not so.
    if (existing.ptRequestId && movesStart) {
      await tx
        .update(ptRequests)
        .set({ scheduleNote: null })
        .where(and(eq(ptRequests.tenantId, tenantId), eq(ptRequests.id, existing.ptRequestId)))
    }

    // A session the completion job marked attended, given an end still to come,
    // is scheduled again: or it would be upcoming on the calendar and over to
    // everyone who could cancel it. The job completes it anew once it ends.
    if (existing.ptRequestId && started && newEndsAt > now) {
      await tx
        .update(ptRequests)
        .set({ status: 'scheduled' })
        .where(
          and(
            eq(ptRequests.tenantId, tenantId),
            eq(ptRequests.id, existing.ptRequestId),
            eq(ptRequests.status, 'attended'),
          ),
        )
    }

    if (touchesRoster) {
      await replaceRoster(tx, tenantId, { kind: 'pt_session', id }, rosterPatch, { actorStaffId: patch.actorStaffId }, patch.onPay)
      // instructor_id / instructor_pay_sgd may have moved under us.
      const [fresh] = await tx
        .select()
        .from(ptSessions)
        .where(and(eq(ptSessions.tenantId, tenantId), eq(ptSessions.id, id)))
        .limit(1)
      if (fresh) row = fresh
    }

    const snapshotOf = (s: typeof ptSessions.$inferSelect) => ({
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      locationId: s.locationId,
      roomId: s.roomId,
    })
    await recordSessionChanged(tenantId, {
      actorStaffId: patch.actorStaffId,
      kind: 'pt',
      sessionId: id,
      ...(await ptSubject(tenantId, id)),
      before: { ...snapshotOf(existing), ...instructorsBefore },
      after: { ...snapshotOf(row), ...(await readInstructors(tenantId, 'pt', id)) },
    })
    return { row, before: { startsAt: existing.startsAt, locationId: existing.locationId, seats: seatsBefore } }
  })
  // Its members are told of a move, a partner that they joined or left. Never throws.
  afterCommit(() => sendPtSessionEditedEmails(tenantId, id, before))
  return saved
}
