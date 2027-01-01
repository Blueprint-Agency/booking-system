import { sql, type SQL } from 'drizzle-orm'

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
