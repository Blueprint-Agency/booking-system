import { and, eq, gte, inArray, lte } from 'drizzle-orm'
import { db } from '../../db'
import { classPackages, promotions, ptPackages } from '../../db/schema/packages'
import { workshopTiers } from '../../db/schema/schedule'
import { now as clockNow } from '../../lib/clock'
import { toCents } from '../../shared/money'
import { assertChargeablePrice, isChargeable, refusePrice } from '../../shared/sale-price'
import type { Tx } from '../schedule/roster'

export type PromotionRow = typeof promotions.$inferSelect
type PromotionParent = 'class_package' | 'pt_package' | 'workshop'
export type PromotionKind = 'percent' | 'special_price'

/**
 * Fetch all in-window active promotions for a set of parent package ids.
 * Used by catalog read paths to surface "from" pricing on each package.
 */
export async function listActivePromotionsFor(
  tenantId: string,
  parentType: PromotionParent,
  parentIds: string[],
  now: Date = clockNow(),
): Promise<Record<string, PromotionRow[]>> {
  if (parentIds.length === 0) return {}
  const rows = await db
    .select()
    .from(promotions)
    .where(
      and(
        eq(promotions.tenantId, tenantId),
        eq(promotions.parentType, parentType),
        eq(promotions.status, 'active'),
        lte(promotions.startsAt, now),
        gte(promotions.endsAt, now),
      ),
    )

  const byParent: Record<string, PromotionRow[]> = {}
  for (const r of rows) {
    if (!parentIds.includes(r.parentId)) continue
    const list = byParent[r.parentId] ?? []
    list.push(r)
    byParent[r.parentId] = list
  }
  return byParent
}

/**
 * Compute the effective (post-promo) price in SGD for a base price and a set of
 * in-window promotions. Returns the winning promotion id (frozen at purchase time)
 * and the effective price as a 2dp string. Best-price-wins; ties broken by lowest
 * sort_id per fe-client-features.md §6.1.
 */
export function bestPrice(
  basePriceSgd: string,
  promos: PromotionRow[],
): { effectivePriceSgd: string; appliedPromotionId: string | null } {
  const base = Number(basePriceSgd)
  let winning: { price: number; promo: PromotionRow } | null = null
  for (const p of promos) {
    let price: number
    if (p.kind === 'percent' && p.percentOff != null) {
      price = base * (1 - p.percentOff / 100)
    } else if (p.kind === 'special_price' && p.specialPriceSgd != null) {
      price = Number(p.specialPriceSgd)
    } else {
      continue
    }
    if (price >= base) continue
    if (
      !winning ||
      price < winning.price ||
      (price === winning.price && p.sortId < winning.promo.sortId)
    ) {
      winning = { price, promo: p }
    }
  }
  if (!winning) return { effectivePriceSgd: base.toFixed(2), appliedPromotionId: null }
  return {
    effectivePriceSgd: winning.price.toFixed(2),
    appliedPromotionId: winning.promo.id,
  }
}

export function serializePromotion(p: PromotionRow) {
  return {
    id: p.id,
    label: p.label,
    kind: p.kind,
    percent_off: p.percentOff,
    special_price_sgd: p.specialPriceSgd,
    starts_at: p.startsAt,
    ends_at: p.endsAt,
  }
}

/**
 * Admin read path: fetch all status='active' promos for a set of parent ids,
 * regardless of time window. Used by the admin list/detail serializers so
 * staff can see future-dated and recently expired (but still active-status)
 * promos they've configured.
 */
export async function listManagedPromotionsFor(
  tenantId: string,
  parentType: PromotionParent,
  parentIds: string[],
): Promise<Record<string, PromotionRow[]>> {
  if (parentIds.length === 0) return {}
  const rows = await db
    .select()
    .from(promotions)
    .where(
      and(
        eq(promotions.tenantId, tenantId),
        eq(promotions.parentType, parentType),
        eq(promotions.status, 'active'),
        inArray(promotions.parentId, parentIds),
      ),
    )
    .orderBy(promotions.sortId)

  const byParent: Record<string, PromotionRow[]> = {}
  for (const r of rows) {
    const list = byParent[r.parentId] ?? []
    list.push(r)
    byParent[r.parentId] = list
  }
  return byParent
}

export interface PromotionWriteInput {
  /** Server-side uuid for an existing active promo, or null/undefined for new. */
  id?: string | null
  label: string
  kind: PromotionKind
  /** For kind='percent': 1..99. Required when kind='percent', ignored otherwise. */
  percentOff?: number | null
  /** For kind='special_price': numeric string e.g. "80.00". Required for that kind. */
  specialPriceSgd?: string | null
  startsAt: Date
  endsAt: Date
}

/** What a parent is sold at before any Promotion: a package's price, or each of a workshop's tiers. */
async function parentPrices(
  tenantId: string,
  parentType: PromotionParent,
  parentId: string,
): Promise<{ id: string; priceSgd: string }[]> {
  if (parentType === 'workshop') {
    return db
      .select({ id: workshopTiers.id, priceSgd: workshopTiers.regularPriceSgd })
      .from(workshopTiers)
      .where(and(eq(workshopTiers.tenantId, tenantId), eq(workshopTiers.workshopId, parentId)))
  }
  const table = parentType === 'class_package' ? classPackages : ptPackages
  return db
    .select({ id: table.id, priceSgd: table.priceSgd })
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.id, parentId)))
}

/** Each price a parent's Promotions bring down to one no card can be charged, keyed by the Promotion, what it lowers and the result. */
async function unchargeablePromotions(
  tenantId: string,
  parentType: PromotionParent,
  parentId: string,
): Promise<Map<string, { label: string; priceSgd: string; promotedSgd: string }>> {
  const now = clockNow()
  const promos = ((await listManagedPromotionsFor(tenantId, parentType, [parentId]))[parentId] ?? []).filter(
    p => p.endsAt > now,
  )
  const out = new Map<string, { label: string; priceSgd: string; promotedSgd: string }>()
  if (promos.length === 0) return out
  const prices = await parentPrices(tenantId, parentType, parentId)
  for (const p of promos) {
    for (const { id, priceSgd } of prices) {
      const { effectivePriceSgd: promotedSgd, appliedPromotionId } = bestPrice(priceSgd, [p])
      if (appliedPromotionId === null || isChargeable(toCents(promotedSgd))) continue
      out.set(`${p.id}:${id}:${promotedSgd}`, { label: p.label, priceSgd, promotedSgd })
    }
  }
  return out
}

/**
 * Runs a save of a parent, its prices or its Promotions, and refuses it whole
 * when a Promotion would then sell something at a price no card can be charged.
 * Judged on what the save leaves, so a price and its Promotions may change
 * together. One that already sold at that price is let through: the form sends
 * every Promotion back, and it must not stop another field being changed.
 */
export async function keepPromotionsChargeable<T>(
  tenantId: string,
  parentType: PromotionParent,
  parentId: string,
  save: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async tx => {
    const before = await unchargeablePromotions(tenantId, parentType, parentId)
    const saved = await save(tx)
    for (const [key, low] of await unchargeablePromotions(tenantId, parentType, parentId)) {
      if (before.has(key)) continue
      refusePrice(
        `The promotion "${low.label}" would bring S$${low.priceSgd} down to S$${low.promotedSgd}. The least a card can be charged is S$0.50.`,
      )
    }
    return saved
  })
}

/**
 * Replace the set of active promotions attached to a parent (class_package /
 * pt_package / workshop). Diff semantics:
 *
 *   - If an incoming item matches an existing active promo by id → UPDATE
 *   - If an existing active promo is not referenced in the payload → soft-archive
 *     (status='archived'). We never hard-delete: `client_packages.applied_promotion_id`
 *     and `class_bookings.applied_promotion_id` FK to this table and must keep
 *     resolving for the audit trail.
 *   - New items (no id, or id that doesn't match an existing active row) → INSERT
 *
 * Runs in a single transaction. Returns the resulting active set ordered by sort_id.
 */
export async function replacePromotionsForParent(
  tenantId: string,
  parentType: PromotionParent,
  parentId: string,
  items: PromotionWriteInput[],
  actorStaffId: string,
): Promise<PromotionRow[]> {
  return keepPromotionsChargeable(tenantId, parentType, parentId, async tx => {
    const existing = await tx
      .select()
      .from(promotions)
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          eq(promotions.parentType, parentType),
          eq(promotions.parentId, parentId),
        ),
      )
    const existingActiveById = new Map(
      existing.filter(p => p.status === 'active').map(p => [p.id, p]),
    )

    const incomingActiveIds = new Set<string>()
    for (const it of items) {
      if (it.id && existingActiveById.has(it.id)) incomingActiveIds.add(it.id)
      if (it.kind === 'special_price') {
        assertChargeablePrice(it.specialPriceSgd, it.id ? existingActiveById.get(it.id)?.specialPriceSgd : null)
      }
    }

    const now = new Date()

    // Soft-archive removed promos.
    for (const e of existingActiveById.values()) {
      if (!incomingActiveIds.has(e.id)) {
        await tx
          .update(promotions)
          .set({ status: 'archived', updatedAt: now })
          .where(and(eq(promotions.tenantId, tenantId), eq(promotions.id, e.id)))
      }
    }

    // Upsert each incoming item.
    for (const item of items) {
      const writeRow = {
        label: item.label,
        kind: item.kind,
        percentOff: item.kind === 'percent' ? item.percentOff ?? null : null,
        specialPriceSgd:
          item.kind === 'special_price' ? item.specialPriceSgd ?? null : null,
        startsAt: item.startsAt,
        endsAt: item.endsAt,
        status: 'active' as const,
      }
      if (item.id && existingActiveById.has(item.id)) {
        await tx
          .update(promotions)
          .set({ ...writeRow, updatedAt: now })
          .where(and(eq(promotions.tenantId, tenantId), eq(promotions.id, item.id)))
      } else {
        await tx.insert(promotions).values({
          tenantId,
          parentType,
          parentId,
          ...writeRow,
          createdByStaffId: actorStaffId,
        })
      }
    }

    return tx
      .select()
      .from(promotions)
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          eq(promotions.parentType, parentType),
          eq(promotions.parentId, parentId),
          eq(promotions.status, 'active'),
        ),
      )
      .orderBy(promotions.sortId)
  })
}
