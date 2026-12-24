import { instantAt } from '../../lib/studio-time'
import { loadTenantById } from '../tenants/tenants'
import { localDate } from '../tenants/term-dates'
import { formatDateRange } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * The studio's own account with ReserveToday. Only ReserveToday can act on it,
 * so it is Admin-only and carries no link: the detail says who to contact.
 *
 * A studio with no card payments is not an item: it may sell by PayNow alone
 * (ADR 0016). Settings, PayNow says whether card payments are set up.
 */

/** A Term this close to its end is worth a heads-up. */
const TERM_WARNING_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000

/** A calendar date plus whole days, as a calendar date (no clock, no zone). */
function plusDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** The Term's end date when it falls within the warning window on the studio's own clock, else null. */
async function endingTermDate(ctx: AttentionContext): Promise<string | null> {
  const tenant = await loadTenantById(ctx.tenantId)
  const end = tenant?.termEndDate
  if (!end) return null
  const today = localDate(ctx.timezone, ctx.now)
  return end <= plusDays(today, TERM_WARNING_DAYS) ? end : null
}

export const studioTermEnding: AttentionProvider = {
  kind: 'studio_term_ending',
  group: 'studio_account',
  appliesTo: ctx => ctx.role === 'admin',
  count: async ctx => ((await endingTermDate(ctx)) ? 1 : 0),
  list: async (ctx): Promise<ProviderItem[]> => {
    const end = await endingTermDate(ctx)
    if (!end) return []
    return [
      {
        subjectId: ctx.tenantId,
        location: null,
        // When the warning began: the start of the window before the end date.
        occurredAt: instantAt(ctx.timezone, plusDays(end, -TERM_WARNING_DAYS), '00:00'),
        title: `Studio plan ends ${formatDateRange(end, end, localDate(ctx.timezone, ctx.now).slice(0, 4))}`,
        detail: 'Contact ReserveToday to renew',
        href: null,
      },
    ]
  },
  seeAllHref: () => null,
}
