import { createHash } from 'node:crypto'
import { sessionsToCover, workshopsOfSeveralDays, type SessionToCover } from '../leave/held-sessions'
import type { EventKind } from '../schedule/occupancy'
import { dismissedSubjects } from './dismissed-subjects'
import { formatStart, joinParts, withLocation } from './format'
import type { AttentionContext, AttentionProvider, CountScope, ProviderItem } from './types'

/**
 * A session still to finish whose instructor, leading or supporting, is on
 * pending or approved leave over it: medical leave is not refused for sessions
 * already held, so an admin has to find a substitute. It goes when the
 * instructor comes off it, it is cancelled or moved, or the leave ends.
 *
 * One day of a workshop of several has another way out. Its instructors are the
 * whole workshop's, so whoever stands in for a day cannot be put on it without
 * taking the other days from the one away: an admin says it is covered instead.
 *
 * Admins only: leave, and who teaches what, are theirs to settle.
 */
const KIND = 'session_needs_substitute'

const PAGE: Record<EventKind, string> = {
  class: 'class',
  workshop_day: 'workshop',
  pt_session: 'pt',
  corporate_session: 'corporate',
}

interface Row extends SessionToCover {
  subjectId: string
  dismissable: boolean
}

/**
 * What a "Covered" stands for: this day, for the leave it was said of. More leave
 * over the same day is another subject, so it is listed again. A UUID, as every
 * subject id is.
 */
function coveredSubject(dayId: string, leaveIds: readonly string[]): string {
  const hex = createHash('sha256').update([dayId, ...[...leaveIds].sort()].join(':')).digest('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`, `a${hex.slice(17, 20)}`, hex.slice(20, 32)].join('-')
}

async function open(ctx: AttentionContext, scope: CountScope): Promise<Row[]> {
  const all = (await sessionsToCover(ctx.tenantId, ctx.now)).filter(s => !scope.locationId || s.locationId === scope.locationId)
  const [several, dismissed] = await Promise.all([
    workshopsOfSeveralDays(ctx.tenantId, all.flatMap(s => (s.kind === 'workshop_day' ? [s.pageId] : []))),
    dismissedSubjects(ctx.tenantId, KIND),
  ])
  return all
    .map((s): Row => {
      const dismissable = s.kind === 'workshop_day' && several.has(s.pageId)
      return { ...s, dismissable, subjectId: dismissable ? coveredSubject(s.id, s.leaveIds) : s.id }
    })
    .filter(s => !dismissed.has(s.subjectId))
}

export const sessionNeedsSubstitute: AttentionProvider = {
  kind: KIND,
  group: 'classes_sessions',
  dismissLabel: 'Covered',
  appliesTo: ctx => ctx.role === 'admin',
  isOpen: async (ctx, subjectId) => (await open(ctx, {})).some(s => s.dismissable && s.subjectId === subjectId),
  count: async (ctx, scope) => (await open(ctx, scope)).length,
  list: async (ctx, limit) =>
    (await open(ctx, {})).slice(0, limit).map((s): ProviderItem => {
      const page = `/admin/schedule/${PAGE[s.kind]}/${s.pageId}`
      return {
        subjectId: s.subjectId,
        location: ctx.locations.find(l => l.id === s.locationId) ?? null,
        occurredAt: s.startsAt,
        deadlineAt: s.startsAt,
        title: `Needs a substitute: ${s.title}`,
        detail: joinParts(
          `${s.away.join(' and ')} ${s.away.length > 1 ? 'are' : 'is'} away`,
          formatStart(s.startsAt, ctx.timezone, ctx.now),
        ),
        href: s.locationId ? withLocation(page, s.locationId) : page,
        ...(s.dismissable ? {} : { notDismissable: true }),
      }
    }),
  seeAllHref: () => null,
}
