import { and, eq } from 'drizzle-orm'
import { bookings } from '../../db/schema/bookings'
import {
  countRefundsNeedingAdmin,
  countUnrefundedWorkshopPlaces,
  listUnrefundedWorkshopPlaces,
  refundsNeedingAdmin,
  type RefundNeedingAdmin,
  type UnrefundedWorkshopPlace,
} from '../billing/refunds'
import { notDismissed } from './dismissed-subjects'
import { formatMoney, joinParts } from './format'
import type { AttentionContext, AttentionProvider, ProviderItem } from './types'

/**
 * The three refunds that need an admin, all in Payments & refunds and
 * all Admin-only, because money is the studio's rather than a location's.
 *
 * `refund_incomplete` and `refund_unconfirmed` are exactly the Refund screens'
 * own rules (`refundProgress`, `REFUND_IN_FLIGHT_MS`), read across the studio
 * by `refundsNeedingAdmin`; they go when every payment is back or the Refund is
 * pressed again. `workshop_cancelled_unrefunded` is the paid places in a
 * cancelled Workshop that nobody refunded (cancelling refunds nobody), one row
 * per Workshop; a place goes when refunded, or dismissed to keep the payment.
 *
 * The subject of the first two is the Purchase. The last's is the booking when
 * one place is left, and it links to the member's page opened on that Purchase;
 * with several it is the Workshop, and the row opens a list of the places. A
 * place paid for before the studio came to the platform has no Purchase until it
 * is marked refunded, so its link names the booking, and its detail says the
 * money goes back by hand.
 */
const isAdmin = (ctx: AttentionContext) => ctx.role === 'admin'
const href = (clientId: string, purchaseId: string) => `/admin/customers/${clientId}?purchase=${purchaseId}`

const incompleteItem = (r: RefundNeedingAdmin): ProviderItem => ({
  subjectId: r.purchaseId,
  location: null,
  occurredAt: r.lastAskedAt,
  title: 'Refund stopped part-way',
  detail: joinParts(r.clientName, `${r.returnedCount} of ${r.paymentCount} payments back`),
  href: href(r.clientId, r.purchaseId),
})

const unconfirmedItem = (r: RefundNeedingAdmin): ProviderItem => ({
  subjectId: r.purchaseId,
  location: null,
  occurredAt: r.stale!.since,
  title: 'Refund not confirmed by Stripe',
  detail: joinParts(r.clientName, formatMoney(r.stale!.amountSgd)),
  href: href(r.clientId, r.purchaseId),
})

export const refundIncomplete: AttentionProvider = {
  kind: 'refund_incomplete',
  group: 'payments_refunds',
  showsAge: true,
  appliesTo: isAdmin,
  count: ctx => countRefundsNeedingAdmin(ctx.tenantId, ctx.now, 'incomplete'),
  list: async (ctx, limit) =>
    (await refundsNeedingAdmin(ctx.tenantId, ctx.now))
      .filter(r => r.incomplete)
      .slice(0, limit)
      .map(incompleteItem),
  seeAllHref: () => null,
}

export const refundUnconfirmed: AttentionProvider = {
  kind: 'refund_unconfirmed',
  group: 'payments_refunds',
  showsAge: true,
  appliesTo: isAdmin,
  count: ctx => countRefundsNeedingAdmin(ctx.tenantId, ctx.now, 'stale'),
  list: async (ctx, limit) =>
    (await refundsNeedingAdmin(ctx.tenantId, ctx.now))
      .filter(r => r.stale)
      .slice(0, limit)
      .map(unconfirmedItem),
  seeAllHref: () => null,
}

/** Not dismissed, as SQL: the count and the list leave the same ones out. */
const undismissed = (ctx: AttentionContext) => notDismissed(ctx.tenantId, 'workshop_cancelled_unrefunded', bookings.id)

/** The open places of each cancelled Workshop, the longest-waiting first. */
async function placesByWorkshop(ctx: AttentionContext): Promise<Map<string, UnrefundedWorkshopPlace[]>> {
  const places = await listUnrefundedWorkshopPlaces(ctx.tenantId, undismissed(ctx))
  places.sort((a, b) => a.cancelledAt.getTime() - b.cancelledAt.getTime() || a.clientName.localeCompare(b.clientName))
  const byWorkshop = new Map<string, UnrefundedWorkshopPlace[]>()
  for (const p of places) byWorkshop.set(p.workshopId, [...(byWorkshop.get(p.workshopId) ?? []), p])
  return byWorkshop
}

const byHand = (p: UnrefundedWorkshopPlace) => p.purchaseId === null
const BY_HAND = 'give back by hand'

const placeItem = (p: UnrefundedWorkshopPlace): ProviderItem => ({
  subjectId: p.bookingId,
  location: null,
  occurredAt: p.cancelledAt,
  title: `Refund owed: ${p.workshopName}`,
  lineTitle: p.clientName,
  detail: joinParts(p.clientName, formatMoney(p.amountSgd), byHand(p) && BY_HAND),
  href: p.purchaseId ? href(p.clientId, p.purchaseId) : `/admin/customers/${p.clientId}?booking=${p.bookingId}`,
})

function workshopItem(workshopId: string, places: UnrefundedWorkshopPlace[]): ProviderItem {
  const first = places[0]!
  if (places.length === 1) return placeItem(first)
  return {
    subjectId: workshopId,
    location: null,
    occurredAt: first.cancelledAt,
    title: `Refunds owed: ${first.workshopName}`,
    detail: joinParts(
      `${places.length} places`,
      formatMoney(places.reduce((sum, p) => sum + Number(p.amountSgd), 0)),
      places.every(byHand) && BY_HAND,
    ),
    href: null,
    lines: places.length,
  }
}

export const workshopCancelledUnrefunded: AttentionProvider = {
  kind: 'workshop_cancelled_unrefunded',
  group: 'payments_refunds',
  dismissLabel: 'Keep payment',
  showsAge: true,
  appliesTo: isAdmin,
  isOpen: async (ctx, subjectId) =>
    (await countUnrefundedWorkshopPlaces(ctx.tenantId, and(undismissed(ctx), eq(bookings.id, subjectId)))) > 0,
  count: async ctx => (await placesByWorkshop(ctx)).size,
  list: async (ctx, limit) =>
    [...(await placesByWorkshop(ctx))].slice(0, limit).map(([workshopId, places]) => workshopItem(workshopId, places)),
  lines: async (ctx, workshopId, limit) => {
    const places = (await placesByWorkshop(ctx)).get(workshopId) ?? []
    // Under the Workshop's name each row is a member, so the detail leaves their name out.
    return {
      count: places.length,
      items: places
        .slice(0, limit)
        .map(p => ({ ...placeItem(p), detail: joinParts(formatMoney(p.amountSgd), byHand(p) && BY_HAND) })),
    }
  },
  seeAllHref: () => null,
}
