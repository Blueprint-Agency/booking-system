/**
 * Archive a staff user. Guards (per user direction 2026-05-19):
 *
 *   - Cannot archive yourself.
 *   - Cannot archive the studio's last active admin — that is the lockout the
 *     guards exist to prevent. Any admin may archive a peer, because a studio
 *     with two of them has a way back in either way.
 *   - Cannot archive someone who still has a session to teach.
 *   - Already-archived target is a no-op (idempotent).
 *
 * They are not keyed on a deploy-time email variable. Studios arrive by
 * provisioning or restore and carry no seeded address, so a check against one
 * would answer `false` for every real row — which would turn "only the main
 * account may archive its peers" into "nobody may, ever". The rule is the one
 * below: count the admins, and refuse to reach zero.
 *
 * After the DB flip the target's Better Auth sessions at this studio are
 * deleted, in the same transaction, so they're booted from the portal
 * immediately, and so are the member sessions they opened by impersonating.
 * requireActiveStaff and clientImpersonation also refuse archived rows on the
 * next request, so that is defense-in-depth, not load-bearing.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { staffInvitations, staffUsers } from '../../db/schema/identity'
import { now as clockNow } from '../../lib/clock'
import { joinName } from '../../lib/name'
import { localDate, zoneFormat } from '../../lib/studio-time'
import { sessionsStillToTeach } from '../schedule/still-teaching'
import { tenantTimezone } from '../tenants/tenants'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../shared/errors'
import { logger } from '../../shared/logger'
import {
  adjustRemainingDays,
  withLeaveFigures,
  type StaffLeaveFigures,
} from '../leave/requests'
import { ALL_INSTRUCTOR_PERMISSIONS, type InstructorPermission } from '../../db/enums'
import { recordUpdate } from '../attention/updates'
import { endImpersonationsBy, endStaffSessionsAt } from './auth-users'
import {
  assertPermissionsTargetInstructor,
  ensureInstructorProfile,
  resolveInstructorPermissions,
  withInstructorPermissions,
  withRosters,
  writeInstructorPermissions,
} from './instructor-permissions'
import { recordStaffAct } from './staff-acts'
import { assertBioWithin } from './staff-bio'
import { isTopRank, STAFF_EDIT_REFUSAL_MESSAGE, staffEditRefusal, TOP_RANK_ROLES } from './staff-rank'

export type StaffUserRow = typeof staffUsers.$inferSelect

/**
 * A staff row as the portal reads it. Assigned Days are columns on the row
 * itself — every staff member takes leave, admins included. `leave` is this
 * Leave Year's Carried, Pool and Remaining, attached by `withLeaveFigures`.
 * `permissions` is an Instructor's stored grant, attached by
 * `withInstructorPermissions`; absent on an Admin, and on an Instructor with no
 * profile row yet, whom the portal is shown with the default.
 */
export type StaffProfileRow = StaffUserRow & {
  leave?: StaffLeaveFigures
  permissions?: InstructorPermission[]
}

/**
 * Refuse the change that would leave a studio with no active admin.
 *
 * Applied to archive and demotion — the paths that take an admin out of
 * circulation. Deletion needs an already-archived row, so archive is where it
 * bites; signing someone out is not guarded, because they can sign back in.
 *
 * Counts the rows that can actually reach the portal: top rank, not archived,
 * not soft-deleted. `requireActiveStaff` refuses the other two, so an archived
 * admin is no way back in and does not count towards the one that must remain.
 *
 * **Locks those rows before counting.** The request is one READ COMMITTED
 * transaction, and a plain count would let two admins archiving each other at
 * once both read `2` and both win. `FOR UPDATE` makes the second wait for the
 * first to commit, then re-checks the rows it waited on — the one just archived
 * no longer matches, so it reads `1` and is refused. The lock is held until the
 * caller's write commits, which is the whole point.
 */
async function assertNotLastAdmin(
  tenantId: string,
  target: { role: StaffUserRow['role']; status: StaffUserRow['status'] },
  code: 'cannot_archive_last_admin' | 'cannot_demote_last_admin',
  message: string,
): Promise<void> {
  if (!isTopRank(target.role) || target.status !== 'active') return
  const activeAdmins = await db
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        inArray(staffUsers.role, TOP_RANK_ROLES),
        eq(staffUsers.status, 'active'),
        isNull(staffUsers.deletedAt),
      ),
    )
    .orderBy(staffUsers.id)
    .for('update')
  if (activeAdmins.length > 1) return
  // 409, not 403: the actor may do this in general; the studio's state is what refuses it.
  throw new ConflictError(code, { message })
}

/**
 * Refuse to archive someone still on a session to come or under way
 * (admin-restructure.md §3): it would run with nobody able to sign in and teach
 * it. The refusal lists every one, for the admin to hand over or cancel first.
 *
 * The row is locked `FOR UPDATE` before they are read, against the key-share lock
 * an assignment takes on it (schedule/roster.ts: ensureInstructors), so an
 * assignment made at the same moment is either listed here or refused there.
 */
async function assertNothingLeftToTeach(tenantId: string, target: StaffUserRow): Promise<void> {
  await db
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, target.id)))
    .for('update')
  const sessions = await sessionsStillToTeach(tenantId, target.id, clockNow())
  if (sessions.length === 0) return
  const when = zoneFormat(await tenantTimezone(tenantId), 'en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const next = sessions[0]!
  const count = sessions.length === 1 ? '1 session' : `${sessions.length} sessions`
  throw new ConflictError('staff_still_assigned', {
    message:
      `${target.name || 'This person'} still has ${count} to teach, the next ${next.title} on ${when.format(next.startsAt)}. ` +
      'Give each to someone else or cancel it, then archive them.',
    sessions: sessions.map(s => ({
      kind: s.kind,
      id: s.id,
      title: s.title,
      starts_at: s.startsAt.toISOString(),
      ends_at: s.endsAt.toISOString(),
    })),
  })
}

export interface ArchiveStaffInput {
  tenantId: string
  targetStaffId: string
  actorStaffId: string
  /** The acting staff member's request, for the `auth_events` row. */
  from?: Headers
}

export async function archiveStaff(input: ArchiveStaffInput): Promise<StaffUserRow> {
  const { tenantId, targetStaffId, actorStaffId } = input

  if (targetStaffId === actorStaffId) {
    throw new ForbiddenError('self_archive_forbidden', {
      message: 'You cannot archive your own staff account.',
    })
  }

  const [target] = await db
    .select()
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.id, targetStaffId),
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!target) throw new NotFoundError('staff_not_found')

  if (target.status === 'archived') {
    // Idempotent — return the existing row unchanged.
    return target
  }

  await assertNotLastAdmin(
    tenantId,
    target,
    'cannot_archive_last_admin',
    'This is the only admin left. Promote someone else to admin before archiving this account.',
  )
  await assertNothingLeftToTeach(tenantId, target)

  const now = new Date()
  const [updated] = await db
    .update(staffUsers)
    .set({
      status: 'archived',
      archivedAt: now,
      archivedByStaffId: actorStaffId,
      updatedAt: now,
    })
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, targetStaffId)))
    .returning()
  if (!updated) throw new ConflictError('staff_archive_failed')

  // Their Better Auth sessions at this studio end in the request's transaction,
  // with the flip. Only this studio's: their login at another studio is another
  // account (ADR 0006), untouched.
  await endStaffSessionsAt(db, tenantId, target.authUserId)
  await endImpersonationsBy(db, tenantId, target.authUserId)
  // Archiving is how a staff member is blocked, so it is logged as one.
  await recordStaffAct({ tenantId, actorStaffId, kind: 'user_blocked', subjectUserId: target.authUserId, from: input.from })

  return updated
}

/**
 * Unarchive a staff user — flip status back to 'active' and clear archived_at.
 * Someone archived before they accepted their invitation goes back to 'pending':
 * unarchiving reopens the invitation, and only accepting it makes them active.
 * Refuses if already active, soft-deleted, or pending (never been activated).
 */
export async function unarchiveStaff(input: {
  tenantId: string
  targetStaffId: string
  actorStaffId: string
  from?: Headers
}): Promise<StaffUserRow> {
  const { tenantId, targetStaffId } = input
  const [target] = await db
    .select()
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.id, targetStaffId),
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!target) throw new NotFoundError('staff_not_found')
  if (target.status !== 'archived') {
    throw new BadRequestError('staff_not_archived', { status: target.status })
  }

  const [unaccepted] = target.acceptedAt
    ? []
    : await db
        .select({ id: staffInvitations.id })
        .from(staffInvitations)
        .where(
          and(
            eq(staffInvitations.tenantId, tenantId),
            eq(staffInvitations.staffUserId, target.id),
            eq(staffInvitations.status, 'pending'),
          ),
        )
        .limit(1)

  const now = new Date()
  const [updated] = await db
    .update(staffUsers)
    .set({
      status: unaccepted ? 'pending' : 'active',
      archivedAt: null,
      archivedByStaffId: null,
      updatedAt: now,
    })
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, targetStaffId)))
    .returning()
  if (!updated) throw new ConflictError('staff_unarchive_failed')
  await recordStaffAct({
    tenantId,
    actorStaffId: input.actorStaffId,
    kind: 'user_unblocked',
    subjectUserId: target.authUserId,
    from: input.from,
  })
  return updated
}

/**
 * Soft-delete a staff user. Row must be currently archived AND not yet
 * deleted. Sets deleted_at = now(); the row stays in DB for audit trail.
 */
export async function softDeleteStaff(input: {
  tenantId: string
  targetStaffId: string
  actorStaffId: string
}): Promise<void> {
  const { tenantId, targetStaffId, actorStaffId } = input
  if (targetStaffId === actorStaffId) {
    throw new ForbiddenError('self_delete_forbidden', {
      message: 'You cannot delete your own staff account.',
    })
  }

  const [target] = await db
    .select()
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.id, targetStaffId),
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!target) throw new NotFoundError('staff_not_found')

  if (target.status !== 'archived') {
    throw new BadRequestError('staff_not_archived', { status: target.status })
  }

  // No last-admin check here: deletion requires an already-archived row
  // (asserted above), and archiving is where that guard bites. An archived
  // admin is not one the studio can sign in with, so it was never the last.

  await db
    .update(staffUsers)
    .set({ deletedAt: sql`now()`, updatedAt: new Date() })
    .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, targetStaffId)))
}

/**
 * Update a staff profile (name/contact/bio fields, role, location grants).
 * The rank rules are enforced HERE, not in the route:
 *
 *   - Editing a target of higher rank is refused; role and location grants are
 *     admin-only and their mere presence refuses the request. Both live in
 *     staffEditRefusal() so they stay testable.
 *
 * On top of that, two guards scoped to *role changes* only — editing your own
 * non-role profile fields (phone, bio, etc.) is fine:
 *
 *   - Cannot change your own role (self_role_edit_forbidden).
 *   - Cannot demote the studio's last active admin (cannot_demote_last_admin).
 */
export interface UpdateStaffProfileInput {
  tenantId: string
  targetStaffId: string
  actorStaffId: string
  patch: {
    firstName?: string
    lastName?: string | null
    phone?: string | null
    address?: string | null
    gender?: StaffUserRow['gender']
    bio?: string | null
    languages?: string[]
    role?: StaffUserRow['role']
    /** The day they joined, `YYYY-MM-DD`; null goes back to the day they accepted. Never a day still to come. */
    joinedOn?: string | null
    /**
     * The Instructor Permissions to grant, the whole set. Only on an Instructor
     * — judged after any role change in the same patch — else
     * `permissions_require_instructor` and nothing is written.
     */
    permissions?: InstructorPermission[]
    /** Assigned Days. Deliberately NOT privilege fields — an admin may set
     *  them, on any staff member, another admin included. */
    annualLeaveDays?: number
    medicalLeaveDays?: number
    studyLeaveDays?: number
    /** The Remaining this staff member should have for the CURRENT Leave Year.
     *  Not a privilege field either. Back-solves that year's Pool — see
     *  services/leave/requests.ts. */
    annualRemainingDays?: number
    medicalRemainingDays?: number
    studyRemainingDays?: number
  }
}

export async function updateStaffProfile(input: UpdateStaffProfileInput): Promise<StaffProfileRow> {
  const { tenantId, targetStaffId, actorStaffId, patch } = input

  const [target] = await db
    .select()
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.id, targetStaffId),
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!target) throw new NotFoundError('staff_not_found')

  const [actor] = await db
    .select()
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        eq(staffUsers.id, actorStaffId),
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!actor) throw new ForbiddenError('actor_not_found')

  const refusal = staffEditRefusal({
    actorRole: actor.role,
    targetRole: target.role,
    touchesPrivilegeFields: patch.role !== undefined,
  })
  if (refusal) {
    throw new ForbiddenError(refusal, { message: STAFF_EDIT_REFUSAL_MESSAGE[refusal] })
  }

  const changingRole = patch.role !== undefined && patch.role !== target.role
  // Judged against the role the target will have once this patch is applied,
  // so "make them an admin and grant permissions" is refused as one request.
  // Before any write, so a refusal writes nothing.
  if (patch.permissions !== undefined) assertPermissionsTargetInstructor(patch.role ?? target.role)
  assertBioWithin(patch.bio, target.bio)
  if (patch.joinedOn && patch.joinedOn > localDate(await tenantTimezone(tenantId), clockNow())) {
    throw new BadRequestError('invalid_request', { message: 'The Joined date can’t be in the future.' })
  }
  if (changingRole) {
    if (targetStaffId === actorStaffId) {
      throw new ForbiddenError('self_role_edit_forbidden', {
        message: 'You cannot change your own role.',
      })
    }
    if (!isTopRank(patch.role!)) {
      await assertNotLastAdmin(
        tenantId,
        target,
        'cannot_demote_last_admin',
        'This is the only admin left. Promote someone else to admin before changing this role.',
      )
    }
  }

  const set: Partial<typeof staffUsers.$inferInsert> = {}
  if (patch.firstName !== undefined || patch.lastName !== undefined) {
    const nextFirstName = patch.firstName !== undefined ? patch.firstName : (target.firstName ?? '')
    const nextLastName = patch.lastName !== undefined ? patch.lastName : target.lastName
    set.firstName = nextFirstName
    set.lastName = nextLastName
    set.name = joinName(nextFirstName, nextLastName)
  }
  if (patch.phone !== undefined) set.phone = patch.phone
  if (patch.address !== undefined) set.address = patch.address
  if (patch.gender !== undefined) set.gender = patch.gender
  if (patch.bio !== undefined) set.bio = patch.bio
  if (patch.languages !== undefined) set.languages = patch.languages
  if (patch.role !== undefined) set.role = patch.role
  if (patch.joinedOn !== undefined) set.joinedOn = patch.joinedOn
  // Assigned Days are columns on the staff row, so they ride along with the
  // rest of the profile. They apply from the NEXT Leave Year.
  if (patch.annualLeaveDays !== undefined) set.annualLeaveDays = patch.annualLeaveDays
  if (patch.medicalLeaveDays !== undefined) set.medicalLeaveDays = patch.medicalLeaveDays
  if (patch.studyLeaveDays !== undefined) set.studyLeaveDays = patch.studyLeaveDays

  const remaining = {
    ...(patch.annualRemainingDays !== undefined ? { annual: patch.annualRemainingDays } : {}),
    ...(patch.medicalRemainingDays !== undefined ? { medical: patch.medicalRemainingDays } : {}),
    ...(patch.studyRemainingDays !== undefined ? { study: patch.studyRemainingDays } : {}),
  }
  // The adjustment goes first because it is the only write here that can be
  // refused (above the Pool, or below zero), and a refusal that has already
  // written half the profile has nothing to roll it back with. It reads the
  // Assigned Days the row holds BEFORE this save: its ceiling is this year's
  // Assigned + Carried, and a new Assigned figure only applies from next year.
  if (Object.keys(remaining).length > 0) {
    await adjustRemainingDays(tenantId, { staffUserId: targetStaffId, ...remaining })
  }

  let row = target
  if (Object.keys(set).length > 0) {
    set.updatedAt = new Date()
    const [updated] = await db
      .update(staffUsers)
      .set(set)
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, targetStaffId)))
      .returning()
    if (!updated) throw new ConflictError('staff_update_failed')
    row = updated
  }
  // Only an admin acts as a member, so the role takes those sessions with it.
  if (changingRole && !isTopRank(row.role)) await endImpersonationsBy(db, tenantId, target.authUserId)
  // An Instructor's profile row is where their permissions live. A staff member
  // made an Instructor here gets one with the default, everything, unless they
  // already have one from before a promotion — that one is kept as it is. A
  // change of role to Admin leaves the row alone, permissions included.
  if (changingRole && row.role === 'instructor') await ensureInstructorProfile(db, tenantId, targetStaffId)
  if (patch.permissions !== undefined) {
    // What they held before this save: their row, or the default.
    const held = await resolveInstructorPermissions({ id: targetStaffId, tenantId, role: 'instructor' })
    await writeInstructorPermissions(db, tenantId, targetStaffId, patch.permissions)
    // Told what changed, in this transaction; a save that changes
    // nothing, or an admin editing themselves, tells no one.
    const now = new Set(withRosters(patch.permissions))
    const granted = ALL_INSTRUCTOR_PERMISSIONS.filter(k => now.has(k) && !held.has(k))
    const revoked = ALL_INSTRUCTOR_PERMISSIONS.filter(k => !now.has(k) && held.has(k))
    if ((granted.length > 0 || revoked.length > 0) && targetStaffId !== actorStaffId) {
      await recordUpdate(tenantId, 'permissions_changed', [targetStaffId], {
        actorName: actor.name,
        granted,
        revoked,
      })
    }
  }
  const [profile] = await withInstructorPermissions(tenantId, await withLeaveFigures(tenantId, [row]))
  return profile ?? row
}
