import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { staffInvitations, staffUsers } from '../../db/schema/identity'
import { now as clockNow } from '../../lib/clock'
import { AppError, NotFoundError } from '../../shared/errors'
import { requireTenantUrl } from '../tenants/urls'
import { isPlaceholderEmail } from './account-access'
import { hasStaffPassword } from './auth-users'
import { mailStaffSetPasswordLink, requestAddress, staffHasPassword } from './better-auth'
import { spendSignInStepBudget, spendStaffLinkBudget } from './rate-limit'

/**
 * The studio portal's email step: the sign-in form asks for the email first,
 * as the super portal's does (`platform-first-sign-in.ts`), and decides the
 * next screen from it.
 *
 *   - 404 `account_not_found` — the address is not current staff at this studio:
 *     nobody invited it, or they have been archived or deleted. The form says it
 *     is not registered, nothing is mailed, and no account is made: staff
 *     accounts come from an admin's invitation only.
 *   - `link_sent` — staff here with no password yet. A set-password link was
 *     mailed if they are active, or still pending with a live invitation.
 *     Following the link sets the password, and the reset accepts the pending
 *     invitation (`acceptInvitationOnPasswordReset`). A lapsed invitation gets
 *     this answer too and is mailed nothing: an admin resends it.
 *   - `password` — everyone else: ask for the password and sign in.
 *
 * "Has a password" means at this studio: logins are per studio, so a
 * password at another studio is not asked for here. The pending case is kept
 * apart all the same, so an invitee is always sent the link that accepts their
 * invitation, never asked for a password that signs in to "this account isn't
 * active here".
 *
 * What the answers reveal is the member form's accepted cost (ADR 0005): whether
 * an address is staff at this studio, and whether it has a password. The budgets
 * below bound how often a caller can ask.
 *
 * Budgeted per address and per email before either answer, as the member step
 * is; the link is budgeted per email on top, so the step cannot flood an inbox —
 * and a spent link budget still answers `link_sent` (`mailWithinBudget`).
 */

type StaffSignInStep = { next: 'password' } | { next: 'link_sent' }

const tooManyRequests = () => new AppError(429, 'too_many_requests')

export async function staffSignInStep(input: {
  tenantId: string
  email: string
  from: Headers
}): Promise<StaffSignInStep> {
  const email = input.email.trim().toLowerCase()
  const { ip } = await requestAddress(input.from)
  if (!(await spendSignInStepBudget(input.tenantId, email, ip))) throw tooManyRequests()

  const [staff] = await db
    .select({ id: staffUsers.id, status: staffUsers.status, authUserId: staffUsers.authUserId })
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, input.tenantId),
        sql`lower(${staffUsers.email}) = ${email}`,
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!staff || staff.status === 'archived') throw new NotFoundError('account_not_found')

  // Pending with an invitation the reset can still accept. Pending with an
  // expired one is not: the link would set a password and leave them pending,
  // and the next visit would mail another — so they are treated as not arrived,
  // and an admin resends the invitation.
  const [invitation] =
    staff.status === 'pending'
      ? await db
          .select({ id: staffInvitations.id })
          .from(staffInvitations)
          .where(
            and(
              eq(staffInvitations.tenantId, input.tenantId),
              eq(staffInvitations.staffUserId, staff.id),
              eq(staffInvitations.status, 'pending'),
              gt(staffInvitations.expiresAt, clockNow()),
            ),
          )
          .limit(1)
      : []
  const invitedHere = Boolean(invitation)
  if (!invitedHere && (await staffHasPassword(email))) return { next: 'password' }

  // An address under `.invalid` is a placeholder for staff imported with no
  // email of their own: nothing sent there reaches anyone.
  const owedLink =
    staff.authUserId &&
    !isPlaceholderEmail(email) &&
    (invitedHere || (staff.status === 'active' && !(await hasStaffPassword(db, staff.authUserId))))
  if (owedLink) await mailWithinBudget(input.from, email, input.tenantId)
  return { next: 'link_sent' }
}

/**
 * Mail the link unless this email's own link budget is spent, which is still
 * answered `link_sent`: the links already mailed are in that inbox. So is the
 * pool's own count for the email, spent by "Forgot password" too.
 *
 * The pool's per-address limit is another matter, shared by everyone on the
 * studio's wifi. Its refusal (`password_link_refused`) reaches the caller, so
 * nobody is told a link is on its way when none was mailed.
 */
async function mailWithinBudget(from: Headers, email: string, tenantId: string): Promise<void> {
  if (!(await spendStaffLinkBudget(tenantId, email))) return
  await mailStaffSetPasswordLink(from, email, await requireTenantUrl('portal', tenantId))
}
