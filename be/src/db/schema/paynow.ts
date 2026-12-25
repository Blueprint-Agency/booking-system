import { boolean, index, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { paynowPaymentStatusEnum } from '../enums'
import { staffUsers } from './identity'
import { purchases } from './ledger'
import { tenantIdColumn } from './tenancy'

/**
 * How a studio takes PayNow itself: one row per studio, written by its admin on
 * the PayNow page. No row reads as switched off (`services/paynow/settings.ts`).
 *
 * Not in `tenant_settings`, which Row-Level Security does not cover: these say
 * where a studio's money goes.
 */
export const tenantPaynowSettings = pgTable(
  'tenant_paynow_settings',
  {
    tenantId: tenantIdColumn().primaryKey(),
    enabled: boolean('enabled').notNull().default(false),
    /** The studio's own PayNow QR, as the picture it uploaded. */
    qrR2Key: text('qr_r2_key'),
    /** Who the member messages once they have paid: digits only, country code first. */
    whatsappNumber: text('whatsapp_number'),
    /** The message that opens in WhatsApp, with its placeholders. Null is the default wording. */
    whatsappMessage: text('whatsapp_message'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedByStaffId: uuid('updated_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
  },
  table => ({
    updatedByStaffIdFkIdx: index('tenant_paynow_settings_updated_by_staff_id_fk_idx').on(table.updatedByStaffId),
  }),
)

/**
 * One checkout paid by the studio's PayNow QR: what the member says they paid,
 * and what staff found.
 *
 * It holds no money. The Purchase beside it stays `open` until staff confirm,
 * and confirming is what writes the `stripe_payments` row the Balance, the
 * Receipt and Finance read. Who the member is comes from the Purchase, so
 * nothing here has to be emptied when a member is permanently deleted.
 */
export const paynowPayments = pgTable(
  'paynow_payments',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    purchaseId: uuid('purchase_id')
      .notNull()
      .references(() => purchases.id, { onDelete: 'restrict' }),
    amountSgd: numeric('amount_sgd', { precision: 10, scale: 2 }).notNull(),
    status: paynowPaymentStatusEnum('status').notNull().default('awaiting'),
    /** When the member said they had paid. */
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    /** When staff confirmed or rejected it, and who. Nobody when the member cancelled it. */
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedByStaffId: uuid('decided_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    /** Why staff rejected it. Shown to the member. */
    rejectReason: text('reject_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    purchaseIdFkIdx: index('paynow_payments_purchase_id_fk_idx').on(table.purchaseId),
    decidedByStaffIdFkIdx: index('paynow_payments_decided_by_staff_id_fk_idx').on(table.decidedByStaffId),
    // One PayNow Payment per Purchase: paying again starts a new checkout.
    purchaseUnique: uniqueIndex('paynow_payments_purchase_unique').on(table.tenantId, table.purchaseId),
    statusIdx: index('paynow_payments_status_idx').on(table.tenantId, table.status, table.submittedAt),
  }),
)
