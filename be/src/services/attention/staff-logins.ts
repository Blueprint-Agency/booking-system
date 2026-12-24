import { and, asc, count, eq, lt } from 'drizzle-orm'
import { db } from '../../db'
import { staffInvitations, staffUsers } from '../../db/schema/identity'
import { formatDay, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * An invitation past its `expires_at` and still `pending`: the rule
 * `findInvitation` (services/auth/invitations.ts) calls expired. Resending moves
 * `expires_at` forward; revoking or accepting leaves `pending`. Admin-only.
 *
 * A lapsed email change and a staff member with no email address are not items:
 * the Staff page marks both on the person's row.
 */
const STAFF_PAGE = '/admin/staff'

const expiredInvitation = (ctx: AttentionContext) =>
  and(
    eq(staffInvitations.tenantId, ctx.tenantId),
    eq(staffInvitations.status, 'pending'),
    lt(staffInvitations.expiresAt, ctx.now),
  )

export const staffInvitationExpired: AttentionProvider = {
  kind: 'staff_invitation_expired',
  group: 'people_email',
  appliesTo: ctx => ctx.role === 'admin',
  count: async ctx => {
    const [row] = await db.select({ n: count() }).from(staffInvitations).where(expiredInvitation(ctx))
    return row?.n ?? 0
  },
  list: async (ctx, limit) => {
    const rows = await db
      .select({
        id: staffInvitations.id,
        email: staffInvitations.email,
        role: staffInvitations.role,
        expiresAt: staffInvitations.expiresAt,
        name: staffUsers.name,
      })
      .from(staffInvitations)
      .leftJoin(staffUsers, eq(staffUsers.id, staffInvitations.staffUserId))
      .where(expiredInvitation(ctx))
      .orderBy(asc(staffInvitations.expiresAt), asc(staffInvitations.id))
      .limit(limit)
    return rows.map(
      (r): ProviderItem => ({
        subjectId: r.id,
        location: null,
        occurredAt: r.expiresAt,
        title: `Invitation expired: ${r.name ?? r.email}`,
        detail: joinParts(r.role === 'admin' ? 'Admin' : 'Instructor', formatDay(r.expiresAt, ctx.timezone)),
        href: `${STAFF_PAGE}?invitation=${r.id}`,
      }),
    )
  },
  seeAllHref: () => STAFF_PAGE,
}
