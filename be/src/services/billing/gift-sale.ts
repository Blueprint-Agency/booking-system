import { sql, type SQL } from 'drizzle-orm'
import { toCents } from '../../shared/money'

/** On a Purchase's metadata: what tells a Staff Sale from a member's own checkout. */
export const SOLD_BY_STAFF = { sold_by: 'staff' } as const

/**
 * Whether the query's `purchases` row is a **gift**: a Staff Sale at S$0. False
 * where a left join found none. A package says so on its own row
 * (`client_packages.complimentary`); a workshop place has only its Purchase.
 *
 * No database import, as `clients/kept-workshop-ticket.ts`, which reads it, has none.
 */
export const isGift: SQL<boolean> = sql<boolean>`coalesce(purchases.total_sgd = 0 AND purchases.metadata->>'sold_by' = 'staff', false)`

/** `isGift`, of a Purchase already read. */
export const isGiftSale = (p: { totalSgd: string; metadata: unknown }): boolean =>
  toCents(p.totalSgd) === 0 && (p.metadata as Record<string, string> | null)?.sold_by === SOLD_BY_STAFF.sold_by

/** What a workshop place was paid with, as far as giving it back goes: a card the provider refunds, money the studio took itself, or nothing. */
export type PlaceMoney = 'card' | 'studio' | 'gift'

/** The `PlaceMoney` of the query's `purchases` row. The studio took it when its payment is not the provider's, or was made before the studio came here. */
export const placeMoney: SQL<PlaceMoney> = sql<PlaceMoney>`case
  when ${isGift} then 'gift'
  when purchases.source_sale_id is not null
    or exists (select 1 from stripe_payments paid where paid.purchase_id = purchases.id and paid.provider <> 'stripe') then 'studio'
  else 'card' end`
