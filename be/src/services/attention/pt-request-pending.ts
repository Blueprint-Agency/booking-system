import { countPtRequestsForAdmin, listPtRequestsForAdmin, type AdminPtRequestView } from '../pt-sessions/list'
import { formatDue, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * A PT request waiting to be scheduled. It is exactly the pending PT queue the
 * caller's own PT page lists (so it resolves when the request is scheduled,
 * cancelled or expires, and an instructor never sees one bound to a colleague):
 *
 *   - Admins: every request in the studio.
 *   - Instructors: with Manage PT sessions, the unbound requests and the ones
 *     bound to them, as `listPtRequestsForAdmin(visibleToInstructorId)` has it.
 */
const base = (ctx: AttentionContext) => `/${ctx.role}/pt-requests`

/** Who the filter is for: an instructor's queue is narrowed; an admin's is not. */
const audience = (ctx: AttentionContext) =>
  ctx.role === 'admin' ? {} : { visibleToInstructorId: ctx.staffId }

function toItem(ctx: AttentionContext, r: AdminPtRequestView): ProviderItem {
  const kind = r.sessionType === '2on1' ? '2-on-1' : '1-on-1'
  const partnerHasNoAccount = r.sessionType === '2on1' && r.coClient !== null && r.coClient.clientId === null
  return {
    subjectId: r.id,
    location: { id: r.location.id, name: r.location.name },
    occurredAt: r.createdAt,
    deadlineAt: r.expiresAt,
    title: `PT request: ${r.client.name}`,
    detail: joinParts(
      r.classType ? `${kind} ${r.classType.name}` : kind,
      // What stops an admin scheduling it matters more than when it runs out.
      ctx.role === 'admin' && partnerHasNoAccount
        ? `${r.coClient?.name ?? 'partner'} needs an account`
        : r.expiresAt && `expires ${formatDue(r.expiresAt, ctx.timezone, ctx.now)}`,
    ),
    href: `${base(ctx)}?request=${r.id}&location=${r.location.id}`,
  }
}

export const ptRequestPending: AttentionProvider = {
  kind: 'pt_request_pending',
  group: 'requests',
  badge: 'pt_requests',
  appliesTo: ctx => ctx.role === 'admin' || ctx.permissions.has('take_pt_bookings'),
  count: (ctx, scope) =>
    countPtRequestsForAdmin(ctx.tenantId, {
      status: 'pending',
      ...(scope.locationId ? { locationIds: [scope.locationId] } : {}),
      ...audience(ctx),
    }),
  list: async (ctx, limit) => {
    const rows = await listPtRequestsForAdmin(ctx.tenantId, {
      status: 'pending',
      soonestFirst: true,
      limit,
      ...audience(ctx),
    })
    return rows.map(r => toItem(ctx, r))
  },
  seeAllHref: base,
  seeAllLabel: 'PT requests',
}
