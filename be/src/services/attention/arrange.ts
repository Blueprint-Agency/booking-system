import type { ProviderItem } from './types'

/**
 * The order of the To do list, with no database: what goes under Today, what
 * comes before what, and which rows a group shows when it can't show them all.
 */

/** One provider's row, with the kind it belongs to. */
export interface KindRow {
  kind: string
  item: Pick<ProviderItem, 'occurredAt' | 'deadlineAt'>
}

const TODAY_MS = 24 * 60 * 60 * 1000

/** Its deadline is inside the next 24 hours, or has passed with the thing still undone. */
export const isDueToday = (item: KindRow['item'], now: Date): boolean =>
  item.deadlineAt != null && item.deadlineAt.getTime() <= now.getTime() + TODAY_MS

/**
 * Soonest deadline first, then what is already late (it gets no worse by
 * waiting behind a class that starts in an hour), then rows with no deadline,
 * oldest first.
 */
export function byUrgency(now: Date): (a: KindRow, b: KindRow) => number {
  const rank = ({ item }: KindRow) => (item.deadlineAt == null ? 2 : item.deadlineAt <= now ? 1 : 0)
  return (a, b) =>
    rank(a) - rank(b) ||
    (a.item.deadlineAt?.getTime() ?? 0) - (b.item.deadlineAt?.getTime() ?? 0) ||
    a.item.occurredAt.getTime() - b.item.occurredAt.getTime()
}

/**
 * The `limit` rows a group shows. Every kind gives one before any kind gives a
 * second, so a long queue of one kind never hides that another has something.
 */
export function fairShare<R extends KindRow>(rows: readonly R[], limit: number, now: Date): R[] {
  const order = byUrgency(now)
  const sorted = [...rows].sort(order)
  const taken = new Map<string, number>()
  return sorted
    .map(row => {
      const turn = taken.get(row.kind) ?? 0
      taken.set(row.kind, turn + 1)
      return { row, turn }
    })
    // Stable: within a turn the rows keep their urgency order.
    .sort((a, b) => a.turn - b.turn)
    .slice(0, limit)
    .map(({ row }) => row)
    .sort(order)
}
