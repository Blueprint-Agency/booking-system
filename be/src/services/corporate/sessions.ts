import { and, asc, eq, gte, inArray, isNull, lt, ne } from 'drizzle-orm'
import { db } from '../../db'
import { corporateRequests, corporateSessions } from '../../db/schema/schedule'
import { locations } from '../../db/schema/catalog'
import { corporatePackages } from '../../db/schema/packages'
import { assertRoomInLocation } from '../schedule/room-conflicts'
import { assertAvailable, eventSubjects, plannedInstructorIds, stillOn } from '../schedule/occupancy'
import { recordSessionAssigned } from '../attention/session-assigned'
import { ensureInstructors, readRoster, replaceRoster } from '../schedule/roster'
import { BadRequestError, NotFoundError } from '../../shared/errors'
import { now as clockNow } from '../../lib/clock'

export type CorporateSessionRow = typeof corporateSessions.$inferSelect

export interface CreateCorporateSessionInput {
  corporatePackageId: string
  clientName: string
  /**
   * The member `clientName` was copied from, when the session is scheduled from
   * their request. The instructor's Update names them, so it is stored with their
   * id and permanent deletion removes it.
   */
  subjectClientId?: string
  mainInstructorId: string
  supportingInstructorIds: string[]
  // Either a studio location (locationId, optionally with a roomId) OR a free-text
  // off-site venue (locationText). Room is optional even for a studio location.
  locationId?: string | null
  locationText?: string | null
  roomId?: string | null
  startsAt: Date
  endsAt: Date
  createdByStaffId: string
}

/**
 * Roster mistakes are NOT in here. Naming the main instructor in the supporting
 * list, or naming someone who isn't an instructor, is refused by the roster
 * module with the same 400 the other three event kinds return
 * (`supporting_instructor_duplicates_main` / `invalid_instructor_id`).
 *
 * Nor are clashes: a taken room or a busy instructor throws
 * ConflictError('schedule_conflict') from the occupancy module — one 409 for
 * both subjects, shared with every other scheduling path.
 */
export type CorporateSessionError =
  | 'package_archived'
  | 'package_not_found'
  | 'bad_time_range'
  | 'location_required'

type CreateCorporateSessionResult =
  | { ok: true; session: CorporateSessionRow }
  | { ok: false; error: CorporateSessionError }

export interface CorporateSessionHydrated extends CorporateSessionRow {
  supportingInstructorIds: string[]
}

/**
 * A Location the session names is this studio's own: another studio's is
 * `invalid_location_id`, the same answer as one that does not exist. It must be
 * open too, unless the session is already `heldAt` it.
 */
async function assertOwnLocation(tenantId: string, locationId: string, heldAt?: string | null): Promise<void> {
  const [row] = await db
    .select({ archivedAt: locations.archivedAt })
    .from(locations)
    .where(and(eq(locations.tenantId, tenantId), eq(locations.id, locationId), isNull(locations.deletedAt)))
    .limit(1)
  if (!row || (row.archivedAt && locationId !== heldAt)) throw new BadRequestError('invalid_location_id')
}

// Instructor conflicts are checked against the roster, not the main-instructor
// COLUMN of each kind: a column scan lets a supporting instructor be
// double-booked, and matches workshops on role='main' only. See
// services/schedule/occupancy.ts.

export async function createCorporateSession(
  tenantId: string,
  input: CreateCorporateSessionInput,
): Promise<CreateCorporateSessionResult> {
  // 1. Time range
  if (input.endsAt <= input.startsAt) {
    return { ok: false, error: 'bad_time_range' }
  }

  // 2. Package must exist and be active
  const [pkg] = await db
    .select()
    .from(corporatePackages)
    .where(
      and(
        eq(corporatePackages.tenantId, tenantId),
        eq(corporatePackages.id, input.corporatePackageId),
        isNull(corporatePackages.deletedAt),
      ),
    )
    .limit(1)
  if (!pkg) return { ok: false, error: 'package_not_found' }
  if (pkg.status !== 'active') return { ok: false, error: 'package_archived' }

  // 3. Location: a studio location_id OR a free-text off-site venue is required.
  const locationText = input.locationText?.trim() || null
  if (!input.locationId && !locationText) {
    return { ok: false, error: 'location_required' }
  }
  if (input.locationId) await assertOwnLocation(tenantId, input.locationId)

  // 4. Room (optional). A room only makes sense inside a studio location; validate
  //    it belongs to that location. Off-site venues carry no room.
  if (input.roomId) {
    if (!input.locationId) return { ok: false, error: 'location_required' }
    // Room must belong to location (throws on mismatch — let the AppError propagate
    // so misconfigured requests still surface 400, consistent with sister-services).
    await assertRoomInLocation(tenantId, input.roomId, input.locationId)
  }

  // One recorded after the fact is news to nobody.
  const over = input.endsAt <= clockNow()

  const session = await db.transaction(async tx => {
    await assertAvailable(
      tx,
      tenantId,
      eventSubjects(input.roomId, [input.mainInstructorId, ...input.supportingInstructorIds]),
      { startsAt: input.startsAt, endsAt: input.endsAt },
    )
    // The session row's own main_instructor_id FK points at
    // instructors.staff_user_id, so the profile row has to exist first.
    await ensureInstructors(tenantId, [input.mainInstructorId], tx)
    const rows = await tx
      .insert(corporateSessions)
      .values({
        tenantId,
        corporatePackageId: input.corporatePackageId,
        clientName: input.clientName,
        mainInstructorId: input.mainInstructorId,
        // Studio location and off-site text are mutually exclusive.
        locationId: input.locationId ?? null,
        locationText: input.locationId ? null : locationText,
        roomId: input.locationId ? (input.roomId ?? null) : null,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        createdByStaffId: input.createdByStaffId,
      })
      .returning()
    const row = rows[0]
    // Invariant: an insert that succeeds returns its row; a refused one throws.
    if (!row) throw new Error('insert returned no rows')

    // Instructor validation, dedup and the main-cannot-be-supporting rule all
    // live in the roster module — nothing to pre-check here.
    await replaceRoster(
      tx,
      tenantId,
      { kind: 'corporate_session', id: row.id },
      { supportingInstructorIds: input.supportingInstructorIds },
      over ? undefined : { actorStaffId: input.createdByStaffId },
    )
    if (!over) {
      await recordSessionAssigned(
        tenantId,
        input.createdByStaffId,
        { kind: 'corporate_session', id: row.id },
        { main: [input.mainInstructorId] },
        { tx, ...(input.subjectClientId ? { subjectClientId: input.subjectClientId } : {}) },
      )
    }
    return row
  })

  return { ok: true, session }
}

export async function getCorporateSession(
  tenantId: string,
  id: string,
): Promise<CorporateSessionHydrated | null> {
  const [row] = await db
    .select()
    .from(corporateSessions)
    .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, id)))
    .limit(1)
  if (!row) return null
  const supports = await listSupportingInstructorIds(tenantId, id)
  return { ...row, supportingInstructorIds: supports }
}

async function listSupportingInstructorIds(
  tenantId: string,
  corporateSessionId: string,
): Promise<string[]> {
  const roster = await readRoster(tenantId, {
    kind: 'corporate_session',
    id: corporateSessionId,
  })
  return roster.filter(r => r.role === 'supporting').map(r => r.instructorId)
}

interface ListCorporateSessionsOpts {
  from?: Date
  to?: Date
  locationId?: string
}

export async function listCorporateSessions(
  tenantId: string,
  opts: ListCorporateSessionsOpts = {},
): Promise<CorporateSessionRow[]> {
  const conds = [eq(corporateSessions.tenantId, tenantId)]
  if (opts.from) conds.push(gte(corporateSessions.endsAt, opts.from))
  if (opts.to) conds.push(lt(corporateSessions.startsAt, opts.to))
  if (opts.locationId) conds.push(eq(corporateSessions.locationId, opts.locationId))

  return db
    .select()
    .from(corporateSessions)
    .where(and(...conds))
    .orderBy(asc(corporateSessions.startsAt))
}

export async function cancelCorporateSession(
  tenantId: string,
  id: string,
  staffId: string,
): Promise<CorporateSessionRow | null> {
  return db.transaction(async tx => {
    // Its request first, the order a request's own cancel takes the two in, so
    // the two cancels wait on each other rather than deadlock.
    const requestId = tx
      .select({ id: corporateSessions.corporateRequestId })
      .from(corporateSessions)
      .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, id)))
    await tx
      .select({ id: corporateRequests.id })
      .from(corporateRequests)
      .where(and(eq(corporateRequests.tenantId, tenantId), inArray(corporateRequests.id, requestId)))
      .for('update')

    const now = new Date()
    const rows = await tx
      .update(corporateSessions)
      .set({
        lifecycle: 'cancelled',
        cancelledAt: now,
        cancelledByStaffId: staffId,
      })
      .where(
        and(
          eq(corporateSessions.tenantId, tenantId),
          eq(corporateSessions.id, id),
          eq(corporateSessions.lifecycle, 'active'),
        ),
      )
      .returning()
    const session = rows[0] ?? null
    if (!session) return null

    if (session.corporateRequestId) {
      await tx
        .update(corporateRequests)
        .set({
          status: 'cancelled',
          resolvedAt: now,
          resolvedByStaffId: staffId,
        })
        .where(
          and(
            eq(corporateRequests.tenantId, tenantId),
            eq(corporateRequests.id, session.corporateRequestId),
            eq(corporateRequests.status, 'scheduled'),
          ),
        )
    }

    return session
  })
}

export type RescheduleCorporateSessionPatch = Partial<
  Omit<CreateCorporateSessionInput, 'createdByStaffId'>
>

export async function rescheduleCorporateSession(
  tenantId: string,
  id: string,
  patch: RescheduleCorporateSessionPatch,
  /** Who made the edit: an instructor it adds is told, unless it was them. */
  actorStaffId?: string,
): Promise<CreateCorporateSessionResult | { ok: false; error: 'not_found' }> {
  const [existing] = await db
    .select()
    .from(corporateSessions)
    .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, id)))
    .limit(1)
  if (!existing) return { ok: false, error: 'not_found' }

  // Compose the proposed state by overlaying the patch.
  const nextCorporatePackageId = patch.corporatePackageId ?? existing.corporatePackageId
  const nextClientName = patch.clientName ?? existing.clientName
  const nextMainInstructorId = patch.mainInstructorId ?? existing.mainInstructorId
  const nextLocationId = patch.locationId ?? existing.locationId
  const nextRoomId = patch.roomId ?? existing.roomId
  const nextLocationText =
    patch.locationText !== undefined
      ? patch.locationText?.trim() || null
      : existing.locationText
  const nextStartsAt = patch.startsAt ?? existing.startsAt
  const nextEndsAt = patch.endsAt ?? existing.endsAt

  // 1. Time range
  if (nextEndsAt <= nextStartsAt) {
    return { ok: false, error: 'bad_time_range' }
  }

  // 2. Package must exist and be active when changed; when unchanged we still
  //    require it to be active (rescheduling an archived-package session would
  //    be inconsistent with createCorporateSession's contract).
  if (patch.corporatePackageId !== undefined) {
    const [pkg] = await db
      .select()
      .from(corporatePackages)
      .where(
        and(
          eq(corporatePackages.tenantId, tenantId),
          eq(corporatePackages.id, nextCorporatePackageId),
          isNull(corporatePackages.deletedAt),
        ),
      )
      .limit(1)
    if (!pkg) return { ok: false, error: 'package_not_found' }
    if (pkg.status !== 'active') return { ok: false, error: 'package_archived' }
  }

  // Location: a studio location_id OR a free-text venue must remain set.
  if (!nextLocationId && !nextLocationText) {
    return { ok: false, error: 'location_required' }
  }
  if (patch.locationId) await assertOwnLocation(tenantId, patch.locationId, existing.locationId)

  if (nextRoomId) {
    if (!nextLocationId) return { ok: false, error: 'location_required' }
    await assertRoomInLocation(tenantId, nextRoomId, nextLocationId)
  }

  const session = await db.transaction(async tx => {
    await assertAvailable(
      tx,
      tenantId,
      eventSubjects(
        nextRoomId,
        await plannedInstructorIds(
          tenantId,
          { kind: 'corporate_session', id },
          {
            ...(patch.mainInstructorId !== undefined
              ? { main: { instructorId: patch.mainInstructorId } }
              : {}),
            ...(patch.supportingInstructorIds !== undefined
              ? { supportingInstructorIds: patch.supportingInstructorIds }
              : {}),
          },
        ),
      ),
      { startsAt: nextStartsAt, endsAt: nextEndsAt },
      { kind: 'corporate_session', id },
      await stillOn(
        tenantId,
        { kind: 'corporate_session', id },
        nextStartsAt.getTime() !== existing.startsAt.getTime() || nextEndsAt.getTime() !== existing.endsAt.getTime(),
      ),
    )
    const set: Partial<typeof corporateSessions.$inferInsert> = {}
    if (patch.corporatePackageId !== undefined) set.corporatePackageId = nextCorporatePackageId
    if (patch.clientName !== undefined) set.clientName = nextClientName
    // main_instructor_id is the roster's column, written below — not here.
    // Re-normalize location/room/text together so studio vs off-site stays coherent.
    if (
      patch.locationId !== undefined ||
      patch.locationText !== undefined ||
      patch.roomId !== undefined
    ) {
      set.locationId = nextLocationId ?? null
      set.locationText = nextLocationId ? null : nextLocationText
      set.roomId = nextLocationId ? (nextRoomId ?? null) : null
    }
    if (patch.startsAt !== undefined) set.startsAt = nextStartsAt
    if (patch.endsAt !== undefined) set.endsAt = nextEndsAt

    let row = existing
    if (Object.keys(set).length) {
      const rows = await tx
        .update(corporateSessions)
        .set(set)
        .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, id)))
        .returning()
      // Read above, outside this transaction — so deleted since, by someone else.
      if (!rows[0]) throw new NotFoundError('corporate_session_not_found')
      row = rows[0]
    }

    if (patch.mainInstructorId !== undefined || patch.supportingInstructorIds !== undefined) {
      await replaceRoster(
        tx,
        tenantId,
        { kind: 'corporate_session', id },
        {
          ...(patch.mainInstructorId !== undefined
            ? { main: { instructorId: patch.mainInstructorId } }
            : {}),
          ...(patch.supportingInstructorIds !== undefined
            ? { supportingInstructorIds: patch.supportingInstructorIds }
            : {}),
        },
        actorStaffId ? { actorStaffId } : undefined,
      )
      // main_instructor_id may have moved under us.
      const [fresh] = await tx
        .select()
        .from(corporateSessions)
        .where(and(eq(corporateSessions.tenantId, tenantId), eq(corporateSessions.id, id)))
        .limit(1)
      if (fresh) row = fresh
    }
    return row
  })

  return { ok: true, session }
}

