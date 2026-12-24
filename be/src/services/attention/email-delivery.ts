import { countBouncing, listBouncing, type BouncingPerson } from '../notifications/bouncing'
import { formatDay, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * People the studio's email isn't reaching (`services/notifications/bouncing.ts`).
 * Admin-only, filed under People & email, and not dismissable: it clears by
 * itself once an address is fixed or mail to it is delivered again.
 *
 * Members are one row, opening Customers on its Bouncing filter. A staff member
 * is a row of their own: their sign-in codes go to the same address, so they
 * may be locked out.
 */
const BOUNCING_CUSTOMERS = '/admin/customers?filter=bouncing'

const TITLE = {
  bounced: (name: string) => `${name}'s email is bouncing`,
  complained: (name: string) => `${name} marked our email as spam`,
  suppressed: (name: string) => `${name}'s email is blocked`,
} as const

const personRow = (ctx: AttentionContext, p: BouncingPerson): ProviderItem => ({
  subjectId: p.id,
  location: null,
  occurredAt: p.at,
  title: TITLE[p.status](p.name),
  detail: joinParts(p.address, formatDay(p.at, ctx.timezone)),
  href: p.kind === 'client' ? `/admin/customers/${p.id}` : `/admin/staff?staff=${p.id}`,
})

export const emailBouncing: AttentionProvider = {
  kind: 'email_bouncing',
  group: 'people_email',
  appliesTo: ctx => ctx.role === 'admin',
  count: async ctx => {
    const { members, staff } = await countBouncing(ctx.tenantId, ctx.now)
    return staff + Math.min(1, members)
  },
  list: async (ctx, limit) => {
    const people = await listBouncing(ctx.tenantId, ctx.now)
    const members = people.filter(p => p.kind === 'client')
    const latest = members.at(-1)
    const memberRows: ProviderItem[] = !latest
      ? []
      : members.length === 1
        ? [personRow(ctx, latest)]
        : [
            {
              subjectId: 'members',
              location: null,
              occurredAt: members[0]!.at,
              title: `${members.length} member emails bouncing`,
              detail: `Latest ${latest.address}`,
              href: BOUNCING_CUSTOMERS,
            },
          ]
    return [...memberRows, ...people.filter(p => p.kind === 'staff').map(p => personRow(ctx, p))].slice(0, limit)
  },
  // Members and staff live on different pages, so no one page lists them all.
  seeAllHref: () => null,
}
