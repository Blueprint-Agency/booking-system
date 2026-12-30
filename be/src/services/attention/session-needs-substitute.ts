import { sessionsToCover, type SessionToCover } from '../leave/held-sessions'
import type { EventKind } from '../schedule/occupancy'
import { formatStart, joinParts, withLocation } from './format'
import type { AttentionContext, AttentionProvider, CountScope, ProviderItem } from './types'

/**
 * A session still to finish whose instructor, leading or supporting, is on
 * pending or approved leave over it: medical leave is not refused for sessions
 * already held, so an admin has to find a substitute. It goes when the
 * instructor comes off it, it is cancelled or moved, or the leave ends.
 * Admins only: leave, and who teaches what, are theirs to settle.
 */
const PAGE: Record<EventKind, string> = {
  class: 'class',
  workshop_day: 'workshop',
  pt_session: 'pt',
  corporate_session: 'corporate',
}

async function open(ctx: AttentionContext, scope: CountScope): Promise<SessionToCover[]> {
  const all = await sessionsToCover(ctx.tenantId, ctx.now)
  return scope.locationId ? all.filter(s => s.locationId === scope.locationId) : all
}

export const sessionNeedsSubstitute: AttentionProvider = {
  kind: 'session_needs_substitute',
  group: 'classes_sessions',
  appliesTo: ctx => ctx.role === 'admin',
  count: async (ctx, scope) => (await open(ctx, scope)).length,
  list: async (ctx, limit) =>
    (await open(ctx, {})).slice(0, limit).map((s): ProviderItem => {
      const page = `/admin/schedule/${PAGE[s.kind]}/${s.pageId}`
      return {
        subjectId: s.id,
        location: ctx.locations.find(l => l.id === s.locationId) ?? null,
        occurredAt: s.startsAt,
        deadlineAt: s.startsAt,
        title: `Needs a substitute: ${s.title}`,
        detail: joinParts(
          `${s.away.join(' and ')} ${s.away.length > 1 ? 'are' : 'is'} away`,
          formatStart(s.startsAt, ctx.timezone, ctx.now),
        ),
        href: s.locationId ? withLocation(page, s.locationId) : page,
      }
    }),
  seeAllHref: () => null,
}
