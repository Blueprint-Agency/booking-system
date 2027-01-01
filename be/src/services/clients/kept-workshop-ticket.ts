import { sql, type SQL } from 'drizzle-orm'
import { isGift } from '../billing/gift-sale'

/**
 * A workshop ticket's money, once the member who held it is permanently
 * deleted.
 *
 * A workshop booking IS the sale: its price, what was paid and the day it was
 * made are on the booking. Deletion takes the booking, as the retention rule
 * says (docs/md/member-data-retention.md), and keeps the Purchase as the
 * studio's accounts. So the ticket's figures are copied onto the Purchase as it
 * is emptied of the member, or the money would leave Finance with the booking
 * and restate a month already closed.
 *
 * Kept in the Purchase's `metadata`, under a key of its own, so nothing that
 * reads checkout's keys there can take it for a sale still to be granted.
 * Nothing in it is about the member: which workshop, when, how much.
 *
 * No database import, like `member-tables.ts`, which uses it.
 */
export interface KeptWorkshopTicket {
  workshop_id: string
  booked_at: string
  list_price_sgd: string
  amount_paid_sgd: string
  promo_code_id: string | null
  /** Given free by the studio (`workshops/staff-sale.ts`), so in no Finance total. Absent from one kept before gifts could be workshops. */
  gift?: boolean
}

/** The metadata a deleted member's workshop Purchase keeps, read off its booking `b`. */
const metadataOf = (gift: SQL) => sql`jsonb_build_object('workshop_ticket', jsonb_build_object(
  'workshop_id', b.workshop_id,
  'booked_at', b.booked_at,
  'list_price_sgd', b.list_price_sgd::text,
  'amount_paid_sgd', b.amount_paid_sgd::text,
  'promo_code_id', b.applied_promo_code_id,
  'gift', ${gift}))`

/**
 * What `purchases.metadata` becomes when its member is deleted: the ticket the
 * Purchase bought, and nothing at all for any other sale. Read while the booking
 * is still there, which `MEMBER_TABLES`' order makes so.
 */
export const erasedPurchaseMetadata: SQL = sql`coalesce(
  (SELECT ${metadataOf(isGift)} FROM bookings b WHERE b.tenant_id = purchases.tenant_id AND b.purchase_id = purchases.id AND b.kind = 'workshop'),
  '{}'::jsonb)`

/**
 * Opens a Purchase for each of the member's workshop tickets that has none: one
 * brought over from the studio's old system, or a free place from before free
 * places opened one. Without it there is no accounts row to keep.
 *
 * Shaped as an imported sale is: paid, holding no money the platform could
 * refund, and carrying a `source_sale_id` (the booking it was recorded on), so
 * the Receipts backfill does not issue one for a sale never made here. It never
 * names the member.
 */
export const openPurchasesForBareTickets = (tenantId: string, clientId: string): SQL => sql`
  INSERT INTO purchases (tenant_id, client_id, kind, total_sgd, amount_paid_sgd, status, settled_at, created_at, source_sale_id, processed_by, processed_by_staff_id, metadata)
  SELECT b.tenant_id, NULL, 'workshop', b.amount_paid_sgd, 0, 'paid', b.booked_at, b.booked_at, b.id::text, b.processed_by, b.processed_by_staff_id, ${metadataOf(sql`false`)}
  FROM bookings b
  WHERE b.tenant_id = ${tenantId} AND b.client_id = ${clientId} AND b.kind = 'workshop' AND b.purchase_id IS NULL`
