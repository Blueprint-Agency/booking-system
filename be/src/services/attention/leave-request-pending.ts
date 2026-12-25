import { daysBetween, instantAt, localDate } from '../../lib/studio-time'
import { countPendingLeaveForDecision, listPendingLeaveForDecision, type PendingLeaveForDecision } from '../leave/pending'
import { formatDateRange, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * A leave request waiting for a decision. Admins are owed every one but their
 * own (unless they are the studio's only active admin): see
 * `listPendingLeaveForDecision`. It resolves when the request is approved,
 * rejected or withdrawn, because it stops being `pending`.
 */
const LEAVE_PAGE = '/admin/leave'

/** Leave starting this soon says so; further off, the dates say enough. */
const SOON_DAYS = 7

const TYPE = { annual: 'Annual', medical: 'Medical', study: 'Study' } as const

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** "starts today", "starts in 3 days", "started 2 days ago"; nothing when it is a while off. */
function startTiming(untilStart: number): string | null {
  if (untilStart > SOON_DAYS) return null
  if (untilStart === 0) return 'starts today'
  return untilStart > 0 ? `starts in ${plural(untilStart, 'day')}` : `started ${plural(-untilStart, 'day')} ago`
}

export function toItem(ctx: AttentionContext, r: PendingLeaveForDecision): ProviderItem {
  const today = localDate(ctx.timezone, ctx.now)
  const half = r.halfDay === 'none' ? '' : ` (${r.halfDay})`
  const flag =
    r.flag && (r.flag.kind === 'study_cap' ? 'over the study cap' : `clashes with ${r.flag.withName}`)

  return {
    subjectId: r.id,
    location: null,
    occurredAt: r.createdAt,
    // The start of its first day on the studio's clock.
    deadlineAt: instantAt(ctx.timezone, r.startDate, '00:00'),
    title: `Leave request: ${r.applicantName}`,
    detail: joinParts(
      TYPE[r.type],
      formatDateRange(r.startDate, r.endDate, today.slice(0, 4)) + half,
      flag,
      startTiming(daysBetween(today, r.startDate)),
    ),
    href: `${LEAVE_PAGE}?request=${r.id}`,
  }
}

export const leaveRequestPending: AttentionProvider = {
  kind: 'leave_request_pending',
  group: 'requests',
  badge: 'leave',
  appliesTo: ctx => ctx.role === 'admin',
  count: ctx => countPendingLeaveForDecision(ctx.tenantId, ctx.staffId),
  list: async (ctx, limit) => (await listPendingLeaveForDecision(ctx.tenantId, ctx.staffId, limit)).map(r => toItem(ctx, r)),
  seeAllHref: () => LEAVE_PAGE,
  seeAllLabel: 'Leave',
}
