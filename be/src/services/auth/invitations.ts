/**
 * Staff invitation lifecycle. A studio's first staff member arrives with the
 * studio, when the super portal creates or restores it; everyone after that is
 * invited through this flow. Instructors share the same email-invite path as
 * admins. See `be-portal.md` §3a.
 *
 * **Invitation-only, in fact.** Nobody signs up. An invitation writes
 * everything a staff member is, in one transaction:
 *
 *   1. the `staff` pool auth user (Better Auth), with no password
 *   2. the `staff_users` row (status='pending'), linked to it by `auth_user_id`
 *   3. the `staff_invitations` row (token, expires_at = now+7d)
 *
 * and then mails a link to `{studio portal origin}/signup?invite_token=…`. That
 * page is where the invitee chooses a password: `acceptInvitation` checks the
 * token, sets the password and activates the row, and the portal signs in with
 * it. There is no webhook matching a stranger's sign-up to a row by address.
 *
 * The link is our token, not a Better Auth reset link, for two reasons: the
 * invitation lives for a week and a reset token for an hour, and the mail is the
 * studio's own invitation copy (`admin_invite` / `instructor_invite`), not a
 * password-reset notice.
 */
import { randomBytes } from 'node:crypto'
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { db } from '../../db'
import type { InstructorPermission } from '../../db/enums'
import type * as schema from '../../db/schema'
import { staffUsers, staffInvitations } from '../../db/schema/identity'
import { instructors } from '../../db/schema/catalog'
import { tenantDisplayName } from '../tenants/mail-identity'
import { requireTenantUrl } from '../tenants/urls'
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors'
import { sendTemplatedEmail } from '../notifications/send'
import { now as clockNow } from '../../lib/clock'
import { splitName, joinName } from '../../lib/name'
import { emailWhen } from '../notifications/email-dates'
import { tenantTimezone } from '../tenants/tenants'
import { withLeaveFigures } from '../leave/requests'
import { spendInboxOrThrow } from './anonymous-gate'
import {
  ensureAuthUser,
  hasStaffPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  deleteStaffLogin,
  renameStaffUser,
  setFirstStaffPassword,
} from './auth-users'
import { assertPermissionsTargetInstructor, withInstructorPermissions, withRosters } from './instructor-permissions'
import type { StaffProfileRow } from './staff-archive'

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

export type StaffUserRow = typeof staffUsers.$inferSelect
export type StaffInvitationRow = typeof staffInvitations.$inferSelect

export type InvitableRole = 'admin' | 'instructor'

export interface InviteAdminInput {
  tenantId: string
  email: string
  role?: InvitableRole
  invitedByStaffId: string
  /**
   * An Instructor's permissions from their first sign-in (be/docs/adr/0012).
   * Omitted: the column's default, Schedule classes alone. On an admin invitation it is
   * refused `permissions_require_instructor`, as a staff update is.
   */
  permissions?: InstructorPermission[]
}

/** A handle an invitation can be written through — `db`, or a transaction on it. */
type Writer = Pick<PostgresJsDatabase<typeof schema>, 'insert' | 'select'>

function cryptoRandomBase64Url(byteLen: number): string {
  return randomBytes(byteLen).toString('base64url')
}

function emailLocalPart(email: string): string {
  const at = email.indexOf('@')
  return at > 0 ? email.slice(0, at) : email
}

/**
 * The set-password link, on the **inviting studio's own portal**.
 *
 * `portalUrl` is that studio's origin, from `requireTenantUrl('portal', …)`, and
 * is a parameter rather than read here so the lookup that can fail happens
 * before the invitation row is written — an admin gets a refusal instead of a
 * committed invitation nobody could be told about.
 *
 * On the studio's own hostname because that is the only place the token is
 * found: an invitation is looked up inside the Tenant it was issued for.
 */
export function buildSignUpUrl(portalUrl: string, email: string, token: string): string {
  return `${portalUrl.replace(/\/+$/, '')}/signup?invite_email=${encodeURIComponent(email)}&invite_token=${encodeURIComponent(token)}`
}

export interface PendingStaffInput {
  tenantId: string
  email: string
  name: string
  role: InvitableRole
  /** Null for a studio's first admin, whom nobody on its staff invited. */
  invitedByStaffId: string | null
  bio?: string | null
  phone?: string | null
  /** Written onto the instructors row an Instructor invitation makes; omitted takes the default. */
  permissions?: InstructorPermission[]
}

/**
 * Write a staff member who has been invited and not yet arrived: the auth user,
 * the pending `staff_users` row linked to it, the instructor profile when the
 * role needs one, and the invitation. Through `tx`, so a caller's transaction
 * takes all of it or none.
 *
 * The auth user is this studio's login for the address, found when it
 * already exists and made otherwise. Staff at another studio have a login there
 * that this one never touches.
 */
export async function writePendingStaff(
  tx: Writer,
  input: PendingStaffInput,
): Promise<{ staff: StaffUserRow; invitation: StaffInvitationRow }> {
  const email = input.email.trim().toLowerCase()
  // The clock's: `now` sets the invitation's expiry, a deadline a rule reads later.
  const now = clockNow()
  const { firstName, lastName } = splitName(input.name)

  const authUserId = await ensureAuthUser(tx, 'staff', { tenantId: input.tenantId, email, name: input.name })

  const [staff] = await tx
    .insert(staffUsers)
    .values({
      tenantId: input.tenantId,
      email,
      name: joinName(firstName, lastName),
      firstName,
      lastName,
      role: input.role,
      status: 'pending',
      invitedAt: now,
      authUserId,
      bio: input.bio ?? null,
      phone: input.phone ?? null,
    })
    .returning()
  // Invariant: an insert that succeeds returns its row; a refused one throws.
  if (!staff) throw new Error('staff_users_insert_failed')

  // Instructor role requires a profile row, which holds their Instructor
  // Permissions. The permissions the invitation
  // stated go on it now, so a teach-only instructor is teach-only from their
  // first sign-in; unstated, the column's default stands.
  if (input.role === 'instructor') {
    await tx.insert(instructors).values({
      tenantId: input.tenantId,
      staffUserId: staff.id,
      ...(input.permissions !== undefined ? { permissions: withRosters(input.permissions) } : {}),
    })
  }

  const [invitation] = await tx
    .insert(staffInvitations)
    .values({
      tenantId: input.tenantId,
      email,
      role: input.role,
      token: cryptoRandomBase64Url(32),
      expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
      status: 'pending',
      invitedByStaffId: input.invitedByStaffId,
      staffUserId: staff.id,
      createdAt: now,
    })
    .returning()
  // Invariant: an insert that succeeds returns its row; a refused one throws.
  if (!invitation) throw new Error('staff_invitations_insert_failed')

  return { staff, invitation }
}

/**
 * Mail an invitation's set-password link, worded for the role.
 *
 * Best-effort, and called OUTSIDE the transaction that wrote the invitation, so
 * a transient mail failure doesn't roll the invitation back. Failures land in
 * `email_log`, and resending is the way to try again.
 */
export async function mailInvitation(input: {
  tenantId: string
  invitation: StaffInvitationRow
  portalUrl: string
  name: string
  inviterName: string
}): Promise<void> {
  const { invitation } = input
  const link = buildSignUpUrl(input.portalUrl, invitation.email, invitation.token)
  await sendTemplatedEmail({
    tenantId: input.tenantId,
    slug: invitation.role === 'instructor' ? 'instructor_invite' : 'admin_invite',
    recipient: { email: invitation.email, userId: invitation.staffUserId, userKind: 'staff' },
    variables: {
      name: input.name,
      inviter_name: input.inviterName,
      invite_url: link,
      expires_at: emailWhen(await tenantTimezone(input.tenantId)).format(invitation.expiresAt),
    },
    // The link is the way into a staff account, so the log keeps it redacted.
    secretVariables: ['invite_url'],
  })
}

/**
 * The name that signs an invitation: the inviting colleague's, or — when there
 * is none, as for a studio's first admin — the studio's. Never the platform's,
 * and never another tenant's.
 */
export async function inviterNameFor(tenantId: string, invitation: StaffInvitationRow): Promise<string> {
  const [inviter] = invitation.invitedByStaffId
    ? await db
        .select({ name: staffUsers.name })
        .from(staffUsers)
        .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, invitation.invitedByStaffId)))
        .limit(1)
    : []
  return inviter?.name ?? tenantDisplayName(tenantId)
}

export type InvitationLookupStatus = 'valid' | 'expired' | 'used' | 'revoked' | 'not_found'

export interface InvitationLookup {
  status: InvitationLookupStatus
  email: string | null
  role: InvitableRole | null
  /**
   * Whether the invitee already has a password **at this studio** — they set
   * one through "Forgot password" before opening the invitation, say — so the
   * page asks them to sign in with it rather than choose one. A password at
   * another studio is that studio's. Always false unless the invitation
   * is `valid`.
   */
  passwordSet: boolean
}

/**
 * The invitation a token names, at the studio whose context is open.
 *
 * Expiry is computed from `expires_at`, NOT persisted: the row stays `pending`
 * so it remains visible in the admin invitation list and a resend (which extends
 * `expires_at`) revives the link.
 *
 * Tenant-scoped by the request's context: tokens are unique per Tenant, and the
 * link was mailed on the inviting studio's own hostname, so a token presented at
 * any other studio finds nothing.
 *
 * An invitee an admin has since archived reads as `revoked`: the archive is the
 * studio's later decision, and only an admin undoes it. The row itself stays
 * `pending`, so unarchiving them opens the link again.
 */
async function findInvitation(tenantId: string, token: string) {
  const [found] = await db
    .select({ inv: staffInvitations, staffStatus: staffUsers.status })
    .from(staffInvitations)
    .leftJoin(
      staffUsers,
      and(eq(staffUsers.tenantId, staffInvitations.tenantId), eq(staffUsers.id, staffInvitations.staffUserId)),
    )
    .where(and(eq(staffInvitations.tenantId, tenantId), eq(staffInvitations.token, token)))
    .limit(1)
  if (!found) return { inv: null, status: 'not_found' as const }
  const { inv } = found
  if (inv.status === 'accepted') return { inv, status: 'used' as const }
  if (inv.status === 'revoked' || found.staffStatus === 'archived') return { inv, status: 'revoked' as const }
  // pending (or a legacy 'expired' status) — treat a past-due invite as expired
  // by comparison, without mutating the row.
  if (inv.status === 'expired' || inv.expiresAt.getTime() < clockNow().getTime()) {
    return { inv, status: 'expired' as const }
  }
  return { inv, status: 'valid' as const }
}

/**
 * Public (unauthenticated) lookup used by the set-password page to render the
 * right state for an invite link. Read-only.
 */
export async function lookupInvitationByToken(tenantId: string, token: string): Promise<InvitationLookup> {
  const { inv, status } = await findInvitation(tenantId, token)
  if (!inv) return { status, email: null, role: null, passwordSet: false }

  let passwordSet = false
  if (status === 'valid' && inv.staffUserId) {
    const [staff] = await db
      .select({ authUserId: staffUsers.authUserId })
      .from(staffUsers)
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, inv.staffUserId)))
      .limit(1)
    if (staff?.authUserId) passwordSet = await hasStaffPassword(db, staff.authUserId)
  }
  return { status, email: inv.email, role: inv.role as InvitableRole, passwordSet }
}

const ACCEPT_REFUSALS = {
  used: 'invitation_used',
  revoked: 'invitation_revoked',
  expired: 'invitation_expired',
} as const

/**
 * Accept an invitation: the link's holder chooses a password, and the pending
 * staff member becomes an active one.
 *
 * Holding the token is the proof. It was mailed to the invited address and
 * nowhere else, which is the same proof a password-reset link rests on.
 *
 * A person who already has a password at this studio keeps it: `password` is
 * ignored, and they sign in with the one they have. A token can set a first
 * password; it can never replace one. A password at another studio is that
 * studio's login, not this one's, and asks nothing of it.
 *
 * In one transaction, with the invitation claimed first by a conditional update,
 * so two tabs submitting the same link cannot both get through.
 */
export async function acceptInvitation(input: {
  tenantId: string
  token: string
  password?: string
  /** The name they go by, replacing the placeholder an invitation starts with. Both or neither. */
  firstName?: string
  lastName?: string
}): Promise<{ email: string }> {
  const { tenantId } = input
  return db.transaction(async tx => {
    const { inv, status } = await findInvitation(tenantId, input.token)
    if (!inv) throw new NotFoundError('invitation_not_found')
    if (status !== 'valid') throw new ConflictError(ACCEPT_REFUSALS[status])

    // Locked, and its status read again: an archive committing between the
    // lookup above and the activation below would otherwise be overwritten.
    // The staff row before the invitation, here and in the two functions below
    // that write both, so no two of them can deadlock.
    const [staff] = inv.staffUserId
      ? await tx
          .select()
          .from(staffUsers)
          .where(
            and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, inv.staffUserId), isNull(staffUsers.deletedAt)),
          )
          .limit(1)
          .for('update')
      : []
    if (!staff) throw new NotFoundError('invitation_not_found')
    if (staff.status === 'archived') throw new ConflictError(ACCEPT_REFUSALS.revoked)

    const now = new Date()
    const [claimed] = await tx
      .update(staffInvitations)
      .set({ status: 'accepted', acceptedAt: now })
      .where(
        and(
          eq(staffInvitations.tenantId, tenantId),
          eq(staffInvitations.id, inv.id),
          eq(staffInvitations.status, 'pending'),
        ),
      )
      .returning({ id: staffInvitations.id })
    if (!claimed) throw new ConflictError('invitation_used')

    // An invitation written before invitations made the auth user is
    // linked here instead.
    const authUserId =
      staff.authUserId ?? (await ensureAuthUser(tx, 'staff', { tenantId, email: staff.email, name: staff.name }))

    if (!(await hasStaffPassword(tx, authUserId))) {
      const password = input.password ?? ''
      if (!password) throw new BadRequestError('password_required')
      if (password.length < MIN_PASSWORD_LENGTH) throw new BadRequestError('password_too_short')
      if (password.length > MAX_PASSWORD_LENGTH) throw new BadRequestError('password_too_long')
      await setFirstStaffPassword(tx, authUserId, password)
    }

    const named =
      input.firstName && input.lastName
        ? { firstName: input.firstName, lastName: input.lastName, name: joinName(input.firstName, input.lastName) }
        : {}
    await tx
      .update(staffUsers)
      .set({ ...named, authUserId, status: 'active', acceptedAt: staff.acceptedAt ?? now, updatedAt: now })
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, staff.id)))
    // The account's name too, so mail the auth pool sends greets them by it.
    if (named.name) await renameStaffUser(tx, authUserId, named.name)

    return { email: staff.email }
  })
}

/**
 * A password reset at a studio where the person is still pending accepts their
 * invitation there.
 *
 * The reset link went to the same inbox the invitation did, so following it is
 * the proof `acceptInvitation` rests on. Without this, "Forgot password" — or
 * the sign-in form's email step, which mails the same link — set a password
 * that then signed into "this account isn't active here", with no admin to
 * activate it when the person is the studio's first.
 *
 * Only an invitation still pending and unexpired: an expired or revoked one was
 * the studio's decision, and a reset does not overturn it. Called from the staff
 * pool's reset hook, in the Tenant context of the portal the reset was made on.
 * Returns whether anyone was activated.
 */
export async function acceptInvitationOnPasswordReset(tenantId: string, authUserId: string): Promise<boolean> {
  return db.transaction(async tx => {
    const [staff] = await tx
      .select()
      .from(staffUsers)
      .where(
        and(
          eq(staffUsers.tenantId, tenantId),
          eq(staffUsers.authUserId, authUserId),
          eq(staffUsers.status, 'pending'),
          isNull(staffUsers.deletedAt),
        ),
      )
      .limit(1)
      // An archive in flight is waited for, and then no longer matches `pending`.
      .for('update')
    if (!staff) return false

    // The expiry is a rule and reads the clock; the acceptance stamps are
    // record stamps and stay on real time.
    const now = new Date()
    const claimed = await tx
      .update(staffInvitations)
      .set({ status: 'accepted', acceptedAt: now })
      .where(
        and(
          eq(staffInvitations.tenantId, tenantId),
          eq(staffInvitations.staffUserId, staff.id),
          eq(staffInvitations.status, 'pending'),
          gt(staffInvitations.expiresAt, clockNow()),
        ),
      )
      .returning({ id: staffInvitations.id })
    if (claimed.length === 0) return false

    await tx
      .update(staffUsers)
      .set({ status: 'active', acceptedAt: staff.acceptedAt ?? now, updatedAt: now })
      .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, staff.id)))
    return true
  })
}

/**
 * Create a pending invitation + send the invite email.
 * Returns the inserted invitation row.
 */
export async function inviteAdmin(input: InviteAdminInput): Promise<StaffInvitationRow> {
  const email = input.email.trim().toLowerCase()
  const role: InvitableRole = input.role ?? 'admin'
  // Permissions describe Instructors only; stated on an admin invitation they
  // are refused rather than stored nowhere and silently dropped.
  if (input.permissions !== undefined) assertPermissionsTargetInstructor(role)

  // Resolved before anything is written. The link is the whole point of an
  // invitation, so a studio the platform cannot build a portal URL for must fail
  // here — not after a `staff_users` row and a token exist for someone who was
  // never told about either.
  const portalUrl = await requireTenantUrl('portal', input.tenantId)

  const invitation = await db.transaction(async tx => {
    // Existing staff with this email blocks invitation. Active or pending = already in use;
    // archived = explicitly refuse re-use (audit log integrity — an admin should restore
    // archived accounts via a separate path, not by re-inviting).
    //
    // Platform-wide rather than per-tenant, for the same reason as
    // `createInstructor`: `staff_users.email` still carries a global unique
    // index, so a scoped check would trade a clean 409 for a constraint error.
    const [existing] = await tx
      .select()
      .from(staffUsers)
      .where(and(sql`lower(${staffUsers.email}) = ${email}`, isNull(staffUsers.deletedAt)))
      .limit(1)
    if (existing) {
      if (existing.status === 'archived') {
        throw new ConflictError('email_was_archived', {
          message:
            'This email was previously archived. Restore the archived account instead of re-inviting.',
        })
      }
      throw new ConflictError('email_in_use', {
        message: `This email is already on the staff list (status=${existing.status}).`,
      })
    }

    // No first/last name is collected at invite time (just email + role), so the
    // address's local part stands in until the person edits their profile.
    const { invitation } = await writePendingStaff(tx, {
      tenantId: input.tenantId,
      email,
      name: emailLocalPart(email),
      role,
      invitedByStaffId: input.invitedByStaffId,
      ...(input.permissions !== undefined ? { permissions: input.permissions } : {}),
    })
    // Last, so a refused invitation costs the inbox nothing, and inside the
    // transaction, so one its inbox has no room for is not left behind unmailed.
    spendInboxOrThrow(email)
    return invitation
  })

  await mailInvitation({
    tenantId: input.tenantId,
    invitation,
    portalUrl,
    name: emailLocalPart(email),
    inviterName: await inviterNameFor(input.tenantId, invitation),
  })

  return invitation
}

export interface ListStaffResult {
  staff: StaffProfileRow[]
  invitations: Array<StaffInvitationRow & { invitedByStaffName: string | null }>
}

/**
 * Returns active/pending staff (archived too with `includeArchived`) plus all
 * pending invitations. Accepted invitations
 * are reflected by the corresponding staff row's status flipping to 'active', so
 * we filter them out of the invitations list to avoid double-display.
 */
export async function listStaffAndInvitations(
  tenantId: string,
  opts?: {
    includeArchived?: boolean
  },
): Promise<ListStaffResult> {
  const includeArchived = opts?.includeArchived ?? false

  const staffRows = await db
    .select()
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, tenantId),
        isNull(staffUsers.deletedAt),
        includeArchived ? sql`true` : sql`${staffUsers.status} <> 'archived'`,
      ),
    )
    .orderBy(desc(staffUsers.createdAt))

  // Assigned Days are columns on the staff row, and every staff member has
  // this Leave Year's figures attached — admins take leave too. An
  // Instructor's permissions ride along from their profile row.
  const staff = await withInstructorPermissions(tenantId, await withLeaveFigures(tenantId, staffRows))

  // Denormalise inviter name via a correlated subquery.
  const invitations = await db
    .select({
      id: staffInvitations.id,
      email: staffInvitations.email,
      role: staffInvitations.role,
      token: staffInvitations.token,
      expiresAt: staffInvitations.expiresAt,
      status: staffInvitations.status,
      invitedByStaffId: staffInvitations.invitedByStaffId,
      staffUserId: staffInvitations.staffUserId,
      createdAt: staffInvitations.createdAt,
      acceptedAt: staffInvitations.acceptedAt,
      revokedAt: staffInvitations.revokedAt,
      invitedByStaffName: sql<string | null>`(SELECT name FROM staff_users WHERE id = ${staffInvitations.invitedByStaffId})`,
    })
    .from(staffInvitations)
    .where(
      and(eq(staffInvitations.tenantId, tenantId), eq(staffInvitations.status, 'pending')),
    )
    .orderBy(desc(staffInvitations.createdAt))

  return { staff, invitations: invitations as ListStaffResult['invitations'] }
}

/**
 * Revoke a pending invitation, taking with it what the invitation made: the
 * still-pending staff row, and the auth user if nobody ever set a password on
 * it. If the invitation has already been accepted, return 409.
 */
export async function revokeInvitation(
  tenantId: string,
  invitationId: string,
  _actorStaffId: string,
): Promise<StaffInvitationRow> {
  return db.transaction(async tx => {
    const read = () =>
      tx
        .select()
        .from(staffInvitations)
        .where(
          and(eq(staffInvitations.tenantId, tenantId), eq(staffInvitations.id, invitationId)),
        )
        .limit(1)
    const [found] = await read()
    if (found?.staffUserId) {
      await tx
        .select({ id: staffUsers.id })
        .from(staffUsers)
        .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, found.staffUserId)))
        .for('update')
    }
    // Read again under the lock: an acceptance it waited for has now committed.
    const [inv] = await read()
    if (!inv) throw new NotFoundError('invitation_not_found')
    if (inv.status === 'accepted') throw new ConflictError('already_accepted')
    if (inv.status !== 'pending') {
      // Already revoked / expired — idempotent return.
      return inv
    }

    const now = new Date()
    const [updated] = await tx
      .update(staffInvitations)
      .set({ status: 'revoked', revokedAt: now })
      .where(
        and(eq(staffInvitations.tenantId, tenantId), eq(staffInvitations.id, invitationId)),
      )
      .returning()

    if (inv.staffUserId) {
      // Only a row that is still pending — anyone who did arrive keeps their
      // audit trail.
      const [removed] = await tx
        .delete(staffUsers)
        .where(
          and(
            eq(staffUsers.tenantId, tenantId),
            eq(staffUsers.id, inv.staffUserId),
            eq(staffUsers.status, 'pending'),
          ),
        )
        .returning({ authUserId: staffUsers.authUserId })
      if (removed?.authUserId) await deleteStaffLogin(tx, removed.authUserId)
    }

    return updated!
  })
}

/**
 * Re-fire the invitation email. Token is unchanged; expires_at extended
 * to now + 7d so the set-password link works again.
 */
export async function resendInvitation(
  tenantId: string,
  invitationId: string,
  _actorStaffId: string,
): Promise<StaffInvitationRow> {
  const [inv] = await db
    .select()
    .from(staffInvitations)
    .where(and(eq(staffInvitations.tenantId, tenantId), eq(staffInvitations.id, invitationId)))
    .limit(1)
  if (!inv) throw new NotFoundError('invitation_not_found')
  if (inv.status !== 'pending') {
    throw new ConflictError('invitation_not_pending', { status: inv.status })
  }

  const [invitee] = inv.staffUserId
    ? await db
        .select({ name: staffUsers.name, role: staffUsers.role, status: staffUsers.status })
        .from(staffUsers)
        .where(and(eq(staffUsers.tenantId, tenantId), eq(staffUsers.id, inv.staffUserId)))
        .limit(1)
    : []
  // The link would open as revoked (`findInvitation`), so none is mailed.
  if (invitee?.status === 'archived') {
    throw new ConflictError('staff_archived', {
      message: 'This person is archived. Unarchive them before resending their invitation.',
    })
  }

  const now = new Date()
  // The clock's: the expiry is a deadline `findInvitation` reads against the
  // clock. `createdAt` is a record stamp and stays on real time.
  const expiresAt = new Date(clockNow().getTime() + INVITE_TTL_MS)

  // Before the extension, for the reason `inviteAdmin` gives: an invitation
  // whose expiry was pushed out but whose email could not be built is a link
  // that silently did not arrive.
  const portalUrl = await requireTenantUrl('portal', tenantId)
  spendInboxOrThrow(inv.email)

  const [updated] = await db
    .update(staffInvitations)
    .set({ createdAt: now, expiresAt })
    .where(and(eq(staffInvitations.tenantId, tenantId), eq(staffInvitations.id, invitationId)))
    .returning()
  // Found above, in another statement — so deleted since, by someone else.
  if (!updated) throw new NotFoundError('invitation_not_found')

  await mailInvitation({
    tenantId,
    invitation: updated,
    portalUrl,
    // An instructor was created with a real name; an invited admin has only the
    // address's local part until they edit their profile.
    name: invitee?.role === 'instructor' ? invitee.name : emailLocalPart(inv.email),
    inviterName: await inviterNameFor(tenantId, updated),
  })

  return updated
}
