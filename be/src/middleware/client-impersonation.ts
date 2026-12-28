import type { MiddlewareHandler } from 'hono'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../db'
import { staffUsers } from '../db/schema/identity'
import { verifyGrant } from '../lib/impersonation-grant'
import { TOP_RANK_ROLES } from '../services/auth/staff-rank'
import { ERROR_CODES } from '../shared/error-codes'
import { setLogContext } from '../shared/logger'
import { tenantId } from './tenant'

/**
 * On client routes (/api/v1/me/*), pairs an impersonation session with its
 * x-impersonation-grant header.
 *
 *   - Neither a grant nor an impersonation session → no-op (normal request).
 *   - An impersonation session with no valid grant → 401. The grant is what
 *     names the admin on every call; without it their calls would pass as
 *     the member's own. The two live exactly as long as each other.
 *   - A grant on a request not signed in through an impersonation session → 401.
 *   - Grant sub ≠ the session's user → 401 (tampering or a cross-wired session;
 *     never silent).
 *   - Grant minted in another tenant → 401. A grant turns a request into "a
 *     an admin acting as this member", so one minted at one studio and
 *     presented at another would be impersonation across the isolation boundary.
 *   - The grant's admin is no longer an active admin of this studio (archived,
 *     deleted, or made an instructor) → 401. A grant says who was allowed to
 *     act as the member when it was signed; the staff row says who still is.
 *   - Everything matches → sets `impersonatedBy` (the admin's
 *     `staff_users.id`, from the grant) + `impersonatedClientId` (the member's
 *     clients row).
 *
 * Must run AFTER clientAuth, which sets `clientSession`.
 */
export const clientImpersonation: MiddlewareHandler = async (c, next) => {
  const session = c.get('clientSession')
  if (!session) return next()

  const header = c.req.header('x-impersonation-grant')
  if (!header && !session.impersonatedBy) return next()

  const grant = header ? verifyGrant(header) : null
  if (!grant || !session.impersonatedBy) {
    return c.json({ error: ERROR_CODES.impersonation_grant_mismatch }, 401)
  }

  if (grant.sub !== session.userId) {
    return c.json({ error: ERROR_CODES.impersonation_subject_mismatch }, 401)
  }

  if (grant.tid !== tenantId(c)) {
    return c.json({ error: ERROR_CODES.impersonation_tenant_mismatch }, 401)
  }

  const [admin] = await db
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(
      and(
        eq(staffUsers.tenantId, grant.tid),
        eq(staffUsers.id, grant.sas),
        inArray(staffUsers.role, TOP_RANK_ROLES),
        eq(staffUsers.status, 'active'),
        isNull(staffUsers.deletedAt),
      ),
    )
    .limit(1)
  if (!admin) {
    return c.json({ error: ERROR_CODES.impersonation_grant_mismatch }, 401)
  }

  c.set('impersonatedBy', grant.sas)
  c.set('impersonatedClientId', c.get('clientId'))
  // The log names the admin by Better Auth user id, like `actorId` — the
  // session's own record of who opened it — not by the grant's staff row id.
  setLogContext({ impersonatedBy: session.impersonatedBy })
  await next()
}
