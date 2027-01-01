/**
 * The studio's workshops with what each tier costs now, for the Admin's
 * Workshops & Retreats page: every location, one page at a time. A price is the
 * one checkout would charge (`tierEffectivePrice`), so the page never offers a
 * second opinion of it.
 */
import { and, asc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm'
import { db } from '../../db'
import { locations } from '../../db/schema/catalog'
import { workshopDays, workshops, workshopTierDays, workshopTiers } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { listActivePromotionsFor } from '../packages/promotions'
import { earlyBirdApplies, tierEffectivePrice } from './book'
import { confirmedPlacesByDay, tierPlacesLeft } from './capacity'

export const PRICE_LIST_VIEWS = ['upcoming', 'past', 'cancelled'] as const
export type PriceListView = (typeof PRICE_LIST_VIEWS)[number]

export interface PricedTier {
  id: string
  name: string
  regularPriceSgd: string
  /** What checkout charges now. */
  priceSgd: string
  /** What lowered it below the regular price, and when that ends; null when nothing did. */
  reduction: { by: 'early_bird' | 'promotion'; until: Date } | null
  /** Places left on the fullest day it covers; null when it covers none. */
  placesLeft: number | null
}

export interface PricedWorkshop {
  id: string
  name: string
  locationName: string
  /** Its first day's start and its last day's end; null until it has a day. */
  startsAt: Date | null
  endsAt: Date | null
  daysCount: number
  tiers: PricedTier[]
}

export async function listWorkshopPrices(
  tenantId: string,
  { view, page, pageSize }: { view: PriceListView; page: number; pageSize: number },
): Promise<{ workshops: PricedWorkshop[]; counts: Record<PriceListView, number> }> {
  const now = clockNow()
  const dates = db
    .select({
      workshopId: workshopDays.workshopId,
      startsAt: sql<Date>`min(${workshopDays.startsAt})`.mapWith(workshopDays.startsAt).as('first_starts_at'),
      endsAt: sql<Date>`max(${workshopDays.endsAt})`.mapWith(workshopDays.endsAt).as('last_ends_at'),
      nextAt: sql`min(${workshopDays.startsAt}) filter (where ${gt(workshopDays.endsAt, now)})`.as('next_at'),
      daysCount: sql<number>`count(*)::int`.as('days_count'),
    })
    .from(workshopDays)
    .where(eq(workshopDays.tenantId, tenantId))
    .groupBy(workshopDays.workshopId)
    .as('dates')

  // Ended as `assertWorkshopOnSale` has it: its last day is over. One with no day yet has not.
  const active = eq(workshops.lifecycle, 'active')
  const ended = sql`(${dates.daysCount} is not null and ${dates.nextAt} is null)`
  const inView: Record<PriceListView, SQL> = {
    upcoming: sql`(${active} and not ${ended})`,
    past: sql`(${active} and ${ended})`,
    cancelled: eq(workshops.lifecycle, 'cancelled'),
  }
  const countOf = (v: PriceListView) => sql<number>`(count(*) filter (where ${inView[v]}))::int`

  const [[counts], rows] = await Promise.all([
    db
      .select({ upcoming: countOf('upcoming'), past: countOf('past'), cancelled: countOf('cancelled') })
      .from(workshops)
      .leftJoin(dates, eq(dates.workshopId, workshops.id))
      .where(eq(workshops.tenantId, tenantId)),
    db
      .select({
        id: workshops.id,
        name: workshops.name,
        locationName: locations.name,
        startsAt: dates.startsAt,
        endsAt: dates.endsAt,
        daysCount: dates.daysCount,
      })
      .from(workshops)
      .innerJoin(locations, eq(locations.id, workshops.locationId))
      .leftJoin(dates, eq(dates.workshopId, workshops.id))
      .where(and(eq(workshops.tenantId, tenantId), inView[view]))
      .orderBy(
        // Soonest next day first; what is over or called off, latest first.
        view === 'upcoming' ? sql`${dates.nextAt} asc nulls last` : sql`${dates.endsAt} desc nulls last`,
        workshops.id,
      )
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ])

  const tiers = await pricedTiers(tenantId, rows.map(r => r.id), now)
  return {
    workshops: rows.map(r => ({ ...r, daysCount: r.daysCount ?? 0, tiers: tiers.get(r.id) ?? [] })),
    counts: counts!,
  }
}

/** Each workshop's tiers in their own order, priced as of `now`. */
async function pricedTiers(tenantId: string, workshopIds: string[], now: Date): Promise<Map<string, PricedTier[]>> {
  const priced = new Map<string, PricedTier[]>()
  if (workshopIds.length === 0) return priced
  const [tierRows, covered, promotions] = await Promise.all([
    db
      .select()
      .from(workshopTiers)
      .where(and(eq(workshopTiers.tenantId, tenantId), inArray(workshopTiers.workshopId, workshopIds)))
      .orderBy(asc(workshopTiers.ord), asc(workshopTiers.id)),
    db
      .select({ tierId: workshopTierDays.workshopTierId, dayId: workshopDays.id, cap: workshopDays.capacityOnline })
      .from(workshopTierDays)
      .innerJoin(workshopDays, eq(workshopDays.id, workshopTierDays.workshopDayId))
      .where(and(eq(workshopTierDays.tenantId, tenantId), inArray(workshopDays.workshopId, workshopIds))),
    listActivePromotionsFor(tenantId, 'workshop', workshopIds, now),
  ])
  const booked = await confirmedPlacesByDay(tenantId, [...new Set(covered.map(d => d.dayId))])

  for (const tier of tierRows) {
    const live = promotions[tier.workshopId] ?? []
    const { baseSgd, appliedPromotionId } = tierEffectivePrice(tier, live, now)
    const promotion = live.find(p => p.id === appliedPromotionId)
    const list = priced.get(tier.workshopId) ?? []
    list.push({
      id: tier.id,
      name: tier.name,
      regularPriceSgd: tier.regularPriceSgd,
      priceSgd: baseSgd,
      reduction: earlyBirdApplies(tier, now)
        ? { by: 'early_bird', until: tier.earlyBirdCutoffAt! }
        : promotion
          ? { by: 'promotion', until: promotion.endsAt }
          : null,
      placesLeft: tierPlacesLeft(covered.filter(d => d.tierId === tier.id), booked),
    })
    priced.set(tier.workshopId, list)
  }
  return priced
}
