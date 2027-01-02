import { pgTable, uuid, text, timestamp, integer, numeric, jsonb, index, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenantIdColumn } from './tenancy'
import { clients, staffUsers } from './identity'
import { locations } from './catalog'
import { clientPackages, corporatePackages } from './packages'
import { bookings } from './bookings'
import {
  auditActorTypeEnum,
  creditMovementActorEnum,
  creditMovementCauseEnum,
  offlinePaymentMethodEnum,
  paymentProviderEnum,
  purchaseKindEnum,
  purchaseStatusEnum,
  saleProcessorEnum,
  stripePaymentKindEnum,
  stripePaymentStatusEnum,
} from '../enums'
import type { PartRefund, RefundReversal } from '../../services/billing/part-refunds'
import type { PurchaseLine } from '../../services/billing/purchase-lines'
import type { ReceiptPayment } from '../../services/receipts/snapshot'
import type { BillingAddress } from '../../services/billing-details/address'

/**
 * A Purchase owns the money; a payment is evidence of part of it.
 *
 * A purchase is not one payment intent, across plans, workshops, Merch and
 * Cross-Location Add-Ons alike: a member paying with two cards needs many
 * payments per purchase, and a Refund of a sale paid across two cards becomes
 * several provider calls. So the sale is a row of its own, holding what was
 * bought, what it costs and how much has been paid, and the payment rows point
 * at it.
 *
 * The rule this makes safe is one comparison, in `services/billing/balance.ts`:
 * **nothing is granted until the Balance reaches zero.** A sale paid in full at
 * the first attempt — the usual shape — is simply a Purchase that closes
 * immediately, which is why nothing a member or an admin can see changes.
 */
export const purchases = pgTable(
  'purchases',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // Nullable for one reason only: a member may be permanently deleted,
    // and every row FK-referencing a Purchase is `restrict` and kept as the
    // studio's accounts — so the Purchase cannot go with them and is emptied of
    // them instead. `client_packages.client_id` is nullable for the same reason.
    // Nothing that creates a Purchase may leave it null.
    clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }),
    kind: purchaseKindEnum('kind').notNull(),
    /**
     * Frozen at creation and never recomputed. The member is told what they owe
     * before their first payment, and a price that could move between the first
     * card and the second would be a debt that grows while it is being settled
     * (story 12).
     */
    totalSgd: numeric('total_sgd', { precision: 10, scale: 2 }).notNull(),
    /**
     * Derived, not authoritative: recomputed from the payment rows every time
     * one lands. Stored so the account page and the finance figures can read a
     * Balance without summing the ledger, never so that it can disagree with it.
     */
    amountPaidSgd: numeric('amount_paid_sgd', { precision: 10, scale: 2 })
      .notNull()
      .default('0.00'),
    status: purchaseStatusEnum('status').notNull().default('open'),
    /**
     * What the webhook grants from — the same key/value bag the checkout session
     * carries, held here so a second payment against the same Purchase grants
     * exactly what the first one would have. Session metadata is capped and
     * editable by anyone holding the session; this is the copy that is neither.
     */
    metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
    /**
     * What was in the sale, line by line: each line's description,
     * quantity, List Price, the discount with the Promotion or Promo Code that
     * gave it, and the amount (`services/billing/purchase-lines.ts`). Frozen
     * when the Purchase opens, from the same prices the provider is asked to
     * charge, and never recomputed; the lines add up to `total_sgd`. What a
     * Receipt is built from.
     *
     * Empty on every Purchase opened before the column existed: nothing here
     * backfills them.
     */
    lines: jsonb('lines').$type<PurchaseLine[]>().notNull().default(sql`'[]'::jsonb`),
    /**
     * Who the sale is billed to: the name and address of the member's
     * Billing details chosen at checkout, copied when the Purchase opens and
     * copied again onto its Receipt. A copy, not a reference, so editing or
     * deleting the set afterwards changes nothing already bought, and a part
     * payment resumed later bills the set it was opened with.
     *
     * Null where no set was chosen: a trial that named none, every Purchase
     * opened before Billing details existed, and those with no member checkout
     * (the webhook fallback, imports).
     */
    billTo: jsonb('bill_to').$type<BillingAddress>(),
    /**
     * The one live checkout session, if a payment is in flight. Singular on
     * purpose: two open sessions against one Purchase is two members' worth of
     * money against one Balance, and there is no way to tell afterwards which
     * one the member meant.
     */
    checkoutSessionId: text('checkout_session_id'),
    /**
     * When the first payment landed that did **not** clear the Balance.
     *
     * Not derivable from the other columns: `amount_paid_sgd` says what is held
     * right now, so a Purchase part-paid at noon and finished at one o'clock is
     * indistinguishable afterwards from one paid in full at the first attempt.
     * The portal has to tell those apart — a member who part-paid is somebody
     * the front desk will meet — and the studio's "money held against nothing
     * granted" figure has to say since when.
     */
    partPaidAt: timestamp('part_paid_at', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    /**
     * When a Purchase with **no payment behind it** was refunded — a sale made
     * before the studio came to the platform, migrated with its return.
     *
     * A Refund of a sale paid here is dated by its payment's `refunded_at`, and
     * Finance reads it there. A migrated sale reached no payment provider, so
     * it has no payment row to carry the date, and this column carries it
     * instead. Null on every Purchase the platform took money for.
     */
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    /**
     * How a Purchase with **no payment behind it** was paid: a sale made
     * before the studio came to the platform, migrated with the method its old
     * system recorded. Null on every Purchase the platform took money for — the
     * payment rows say how those were paid, each on its own.
     */
    offlineMethod: offlinePaymentMethodEnum('offline_method'),
    /** The old system's own name for the method ("Visa/MC", "PayNow QR"), kept as it said it. */
    offlineMethodLabel: text('offline_method_label'),
    /** The old system's id for the sale, so a migrated Purchase can be traced back to it. */
    sourceSaleId: text('source_sale_id'),
    /**
     * The corporate package this sale was for. The Corporate Request and the
     * metadata name it too, and both go when the member is permanently deleted;
     * this stays, so Finance goes on filing the sale under its Entity.
     */
    corporatePackageId: uuid('corporate_package_id').references(() => corporatePackages.id, { onDelete: 'restrict' }),
    /**
     * A Cross-Location Add-On's own sale: the amount staff corrected it to, null
     * when they never did. `total_sgd` stays what was charged.
     */
    correctedSgd: numeric('corrected_sgd', { precision: 10, scale: 2 }),
    /**
     * A Cross-Location Add-On's own sale: the Location it was sold at, once the
     * plan's Home Location has moved since. Null means the plan still says it.
     */
    soldLocationId: uuid('sold_location_id').references(() => locations.id, { onDelete: 'restrict' }),
    /**
     * Who **Processed** this sale, as staff chose: the customer, or the staff
     * member in the next column. Null where nobody chose, which reads as the
     * customer on a sale they made themselves and as Not set on any other
     * (`services/billing/sale-processor.ts`, which writes the two together: a
     * staff member is named exactly when one processed it). Nullable for good: a release from
     * before it goes on inserting sales while the next one is deployed.
     */
    processedBy: saleProcessorEnum('processed_by'),
    processedByStaffId: uuid('processed_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    clientIdFkIdx: index('purchases_client_id_fk_idx').on(table.clientId),
    corporatePackageIdFkIdx: index('purchases_corporate_package_id_fk_idx').on(table.corporatePackageId),
    soldLocationIdFkIdx: index('purchases_sold_location_id_fk_idx').on(table.soldLocationId),
    processedByStaffIdFkIdx: index('purchases_processed_by_staff_id_fk_idx')
      .on(table.processedByStaffId)
      .where(sql`${table.processedByStaffId} IS NOT NULL`),
    clientCreatedIdx: index('purchases_client_created_idx').on(
      table.tenantId,
      table.clientId,
      table.createdAt,
    ),
    // Also the whole of the "money held against nothing granted" read,
    // which is `sum(amount_paid_sgd) where status = 'open'`. A member's own
    // unfinished purchases come off `clientCreatedIdx` below, which already
    // leads with the two columns that query filters on and ends with the one it
    // orders by — so part payment needed no index of its own.
    // The status is in the `where` because an enum column cannot narrow a lookup
    // behind Row-Level Security (see `bookings_check_in_pending_idx`).
    openIdx: index('purchases_open_idx').on(table.tenantId).where(sql`${table.status} = 'open'`),
    refundedIdx: index('purchases_refunded_idx')
      .on(table.tenantId, table.refundedAt)
      .where(sql`${table.status} = 'refunded'`),
    // Scoped to the Tenant for the same reason `stripe_payments_intent_unique`
    // is (migration 0040): a studio's archive restored beside its source keeps
    // the provider's identifiers in both.
    checkoutSessionUnique: uniqueIndex('purchases_checkout_session_unique').on(
      table.tenantId,
      table.checkoutSessionId,
    ),
  }),
)

export const manualAdjustments = pgTable(
  'manual_adjustments',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    clientPackageId: uuid('client_package_id')
      .notNull()
      .references(() => clientPackages.id, { onDelete: 'restrict' }),
    delta: integer('delta').notNull(),
    reason: text('reason').notNull(),
    actedByStaffId: uuid('acted_by_staff_id').references(() => staffUsers.id, {
      onDelete: 'restrict',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    actedByStaffIdFkIdx: index('manual_adjustments_acted_by_staff_id_fk_idx').on(table.actedByStaffId),
    clientIdFkIdx: index('manual_adjustments_client_id_fk_idx').on(table.clientId),
    clientPackageIdFkIdx: index('manual_adjustments_client_package_id_fk_idx').on(table.clientPackageId),
    clientCreatedIdx: index('manual_adjustments_client_created_idx').on(table.tenantId, table.clientId, table.createdAt),
    packageIdx: index('manual_adjustments_package_idx').on(table.tenantId, table.clientPackageId),
  }),
)

/**
 * A Credit movement: one row per change to a package's balance, and per
 * forfeit that left it unchanged, written by `services/packages/ledger.ts` in
 * the same transaction as the change. `balance_after` is the stored balance
 * once the row's `delta` is applied (null on an Unlimited Plan), so a package's
 * history reads newest-first and reconciles with its balance.
 *
 * `manual_adjustments` is still written beside it, as the free-text audit of
 * who changed what; this is the history a member and staff read.
 */
export const creditMovements = pgTable(
  'credit_movements',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    // The package's own history: it goes with the package (a Remove deletes one).
    clientPackageId: uuid('client_package_id')
      .notNull()
      .references(() => clientPackages.id, { onDelete: 'cascade' }),
    // The booking the movement was for, when there is one. The balance change
    // stands even if the booking row is ever deleted.
    bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
    cause: creditMovementCauseEnum('cause').notNull(),
    delta: integer('delta').notNull(),
    balanceAfter: integer('balance_after'),
    actor: creditMovementActorEnum('actor').notNull(),
    actedByStaffId: uuid('acted_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    /** A staff adjustment's own reason. Staff-only: never sent to the member. */
    note: text('note'),
    // The statement's time, not the transaction's: one transaction can write
    // two movements (an expiry swept on the way to a booking), and the
    // history orders them by this.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  table => ({
    clientIdFkIdx: index('credit_movements_client_id_fk_idx').on(table.clientId),
    clientPackageIdFkIdx: index('credit_movements_client_package_id_fk_idx').on(table.clientPackageId),
    bookingIdFkIdx: index('credit_movements_booking_id_fk_idx').on(table.bookingId),
    actedByStaffIdFkIdx: index('credit_movements_acted_by_staff_id_fk_idx').on(table.actedByStaffId),
    packageCreatedIdx: index('credit_movements_package_created_idx').on(
      table.tenantId,
      table.clientPackageId,
      table.createdAt,
    ),
  }),
)

export const auditLog = pgTable(
  'audit_log',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    actorStaffId: uuid('actor_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    actorType: auditActorTypeEnum('actor_type').notNull(),
    action: text('action').notNull(),
    targetTable: text('target_table').notNull(),
    targetId: uuid('target_id').notNull(),
    payload: jsonb('payload'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    actorStaffIdFkIdx: index('audit_log_actor_staff_id_fk_idx').on(table.actorStaffId),
    targetIdx: index('audit_log_target_idx').on(table.tenantId, table.targetTable, table.targetId, table.createdAt),
    actorIdx: index('audit_log_actor_idx').on(table.tenantId, table.actorStaffId, table.createdAt),
    actionIdx: index('audit_log_action_idx').on(table.tenantId, table.action, table.createdAt),
    // Only the rows that changed an instructor's pay, for the mark Finance puts
    // on them. Used because `editedPay` (services/payroll/history.ts) says
    // exactly this in its own text: change the two together.
    payChangeIdx: index('audit_log_pay_change_idx')
      .on(table.tenantId, table.targetId)
      .where(sql`${table.payload}->'detail'->'pay'->'from_sgd' is distinct from ${table.payload}->'detail'->'pay'->'to_sgd'`),
  }),
)

/**
 * The audit trails of deleted studios (docs/adr/0008). Audit rows are never
 * deleted (prd §3.9): deleting a studio moves its `audit_log` rows here, in the
 * same transaction, before anything of the studio goes.
 *
 * **Platform data, not a studio's.** Each row is an `audit_log` row as it was,
 * with its `tenant_id` swapped for the former studio's id, Slug and name as
 * plain values — no foreign key, since the studio is gone, and no `tenant_id`:
 * the column is `former_tenant_id`, so neither the Row-Level Security sweep
 * (`ensureTenantIsolation`), nor the studio archive and delete
 * (`tenantTableOrder`), nor member export and deletion pick the table up, as
 * `former_slugs` stays out by `renamed_tenant_id`. `actor_staff_id` points at
 * nothing for the same reason.
 *
 * Row-Level Security of its own, in migration 0106: readable only outside every
 * Tenant context (the super portal), insertable only inside the context of the
 * studio it names (the delete runs there), and never updated or deleted.
 */
export const auditLogArchive = pgTable(
  'audit_log_archive',
  {
    // The `audit_log` row's own id, kept.
    id: uuid('id').primaryKey(),
    formerTenantId: uuid('former_tenant_id').notNull(),
    formerTenantSlug: text('former_tenant_slug').notNull(),
    formerTenantName: text('former_tenant_name').notNull(),
    formerTenantDeletedAt: timestamp('former_tenant_deleted_at', { withTimezone: true }).notNull().defaultNow(),
    actorStaffId: uuid('actor_staff_id'),
    actorType: auditActorTypeEnum('actor_type').notNull(),
    action: text('action').notNull(),
    targetTable: text('target_table').notNull(),
    targetId: uuid('target_id').notNull(),
    payload: jsonb('payload'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  table => ({
    formerTenantIdx: index('audit_log_archive_former_tenant_idx').on(table.formerTenantId, table.createdAt),
  }),
)

export const stripePayments = pgTable(
  'stripe_payments',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // Unique per Tenant, not platform-wide — see `paymentIntentUnique` below.
    paymentIntentId: text('payment_intent_id').notNull(),
    /**
     * The sale this payment is evidence of part of. **NOT NULL**: it is the
     * only route from money to what the money bought, because the plan and the
     * booking point at the Purchase and not at an intent.
     *
     * The webhook opens one rather than writing null if a session ever arrives
     * without one in its metadata — see `purchaseForPayment`.
     */
    purchaseId: uuid('purchase_id')
      .notNull()
      .references(() => purchases.id, { onDelete: 'restrict' }),
    amountSgd: numeric('amount_sgd', { precision: 10, scale: 2 }).notNull(),
    kind: stripePaymentKindEnum('kind').notNull(),
    // Null once the member is permanently deleted: the payment is the
    // studio's to keep for its accounts, the member's identity is not.
    clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }),
    bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'restrict' }),
    clientPackageId: uuid('client_package_id').references(() => clientPackages.id, {
      onDelete: 'restrict',
    }),
    status: stripePaymentStatusEnum('status').notNull().default('pending'),
    /**
     * The provider account this payment was taken on — **null is the platform's
     * own**, not "unknown".
     *
     * Written once, at capture, and never updated. A studio that moves onto its
     * own account leaves its history behind on the platform's, because
     * no provider will hand a payment intent from one account to another; so a
     * Refund years later has to be issued on the account the money actually
     * came in on, and the studio's *current* credentials are the wrong answer
     * to that question. This column is the right one.
     */
    providerAccountId: text('provider_account_id'),
    /**
     * Who took the money. A `paynow` row is a PayNow Payment staff confirmed:
     * its `payment_intent_id` is this platform's own, no provider knows it, and
     * it has no `provider_account_id`. This column is what tells it from a
     * payment on the platform's former account, which has none either.
     */
    provider: paymentProviderEnum('provider').notNull().default('stripe'),
    receiptUrl: text('receipt_url'),
    /**
     * How this payment was paid, copied off the provider's charge when it
     * succeeds. Best-effort, like the receipt: null means "not read",
     * never "no method".
     *
     * `method` is the provider's own name for the method type — `card`,
     * `paynow`, `grabpay` — kept as text so a method a studio switches on later
     * is recorded without a code change. Finance groups the names into its
     * categories (`services/finance/methods.ts`).
     */
    method: text('method'),
    /** For a card: the brand as the provider names it (`visa`, `mastercard`). */
    cardBrand: text('card_brand'),
    cardLast4: text('card_last4'),
    /** For a card that came through a wallet: which one (`apple_pay`, `google_pay`). */
    wallet: text('wallet'),
    /**
     * What Stripe kept of this payment, read off its balance transaction
     * (`services/billing/stripe-fees.ts`). Null is "not read", never nothing:
     * it is not there yet right after a payment, and may never be readable for
     * one taken on an account since disconnected. Stripe keeps it on a Refund,
     * so it stays. Always null on money that did not go through Stripe.
     */
    feeSgd: numeric('fee_sgd', { precision: 10, scale: 2 }),
    /** When to ask Stripe for the fee again. Null on one not asked for yet. */
    feeNextTryAt: timestamp('fee_next_try_at', { withTimezone: true }),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    /**
     * When the portal asked the provider to return this payment.
     *
     * A Refund lands only when `charge.refunded` does, and until then the row
     * still reads `succeeded` — so without this the portal showed the payment
     * as Paid and offered the Refund again. Set once the provider has accepted
     * the call, never cleared: `refunded_at` is what says the money is back. A
     * refund made on the provider's own dashboard never sets it.
     */
    refundRequestedAt: timestamp('refund_requested_at', { withTimezone: true }),
    /**
     * Money that went back without returning the whole payment: each **Part
     * Refund** made on the provider's dashboard, and each Dispute lost for less
     * than the payment. Oldest first, each dated the day it happened so Finance
     * never restates a closed month. A Part Refund ends nothing the payment bought.
     */
    partRefunds: jsonb('part_refunds').$type<PartRefund[]>().notNull().default(sql`'[]'::jsonb`),
    /**
     * Money that went back and then came back to the studio: a refund the
     * provider could not complete, or a lost Dispute later won. The payment is
     * `succeeded` again, and Finance lists both halves, each on its own day.
     */
    refundReversals: jsonb('refund_reversals').$type<RefundReversal[]>().notNull().default(sql`'[]'::jsonb`),
    /** The provider's id for the **Dispute** the member's bank opened on this payment. The latest, if it had several. */
    disputeId: text('dispute_id'),
    /** The provider's own word for where that Dispute stands (`needs_response`, `under_review`, `won`, `lost`). */
    disputeStatus: text('dispute_status'),
    disputedAt: timestamp('disputed_at', { withTimezone: true }),
    /** When the provider stops taking the studio's answer to it. */
    disputeDueAt: timestamp('dispute_due_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    bookingIdFkIdx: index('stripe_payments_booking_id_fk_idx').on(table.bookingId),
    clientIdFkIdx: index('stripe_payments_client_id_fk_idx').on(table.clientId),
    clientPackageIdFkIdx: index('stripe_payments_client_package_id_fk_idx').on(table.clientPackageId),
    purchaseIdFkIdx: index('stripe_payments_purchase_id_fk_idx').on(table.purchaseId),
    // Scoped to the Tenant. Every lookup in `billing/webhook-handler.ts` already
    // pairs the intent id with a tenant id — the webhook resolves the Tenant
    // from the client in the intent's metadata before it asks about the payment
    // — so nothing depended on the constraint being platform-wide, and a
    // platform-wide one stops a studio's archive being restored beside it.
    paymentIntentUnique: uniqueIndex('stripe_payments_intent_unique').on(
      table.tenantId,
      table.paymentIntentId,
    ),
    clientCreatedIdx: index('stripe_payments_client_created_idx').on(table.tenantId, table.clientId, table.createdAt),
    // Every recompute of a Balance reads a Purchase's payments by this.
    purchaseIdx: index('stripe_payments_purchase_idx').on(table.tenantId, table.purchaseId),
    // The few payments a Refund ever touched: what the bell and Finance ask
    // after, out of every payment the studio took.
    refundIdx: index('stripe_payments_refund_idx')
      .on(table.tenantId, table.purchaseId)
      .where(sql`${table.status} = 'refunded' OR ${table.refundRequestedAt} IS NOT NULL`),
    // The payments still without a fee: what the sweep asks for, few once it has caught up.
    feeMissingIdx: index('stripe_payments_fee_missing_idx')
      .on(table.tenantId, table.createdAt)
      .where(sql`${table.provider} = 'stripe' AND ${table.feeSgd} IS NULL`),
    // Two questions the bell asks on every page, each about a handful of
    // payments: the ones in a dispute, and the ones whose refund came back.
    disputedIdx: index('stripe_payments_disputed_idx').on(table.tenantId).where(sql`${table.disputeStatus} IS NOT NULL`),
    reversedIdx: index('stripe_payments_reversed_idx')
      .on(table.tenantId)
      .where(sql`${table.refundReversals} <> '[]'::jsonb`),
  }),
)

/**
 * Who a member is **at the payment provider** — the id their saved cards hang
 * off.
 *
 * A card cannot be saved against an email. It is saved against a Customer, so
 * until a member is one, every checkout is a card number typed in full, and the
 * next one is the same number typed again.
 *
 * ## One row per member *per account*, which is the whole reason this is a table
 *
 * A Customer id belongs to the account it was created on and means nothing
 * anywhere else. A studio can supply its own credentials, so the
 * account a member's cards live on is not a property of the member — it is a
 * property of where the studio sells *today*. A studio that moves accounts
 * leaves its members' old Customers behind, exactly as it leaves its payments
 * behind (`stripe_payments.provider_account_id`), and the first checkout on the
 * new account makes each member a Customer there. Both rows then coexist, one
 * per account, and each is only ever read together with its account.
 *
 * That is also what "cards saved at one studio never appear at another" reduces
 * to here: the lookup is `(tenant_id, client_id, account)`, with Row-Level
 * Security as the backstop under it. Two studios that once sold on the *same*
 * platform account still got a Customer each, because the Tenant is in the key.
 *
 * `provider_account_id` follows the convention `stripe_payments` set: **NULL is
 * the platform's own account**, not "unknown" — history only, since the platform
 * account is not used and every new row names a studio's.
 *
 * Nothing here is a secret and nothing here is money. It is a pointer, and if
 * the whole table were lost the worst that happens is every member is asked to
 * type a card number once more.
 */
export const paymentCustomers = pgTable(
  'payment_customers',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    /**
     * The member. **NOT NULL**, and deleted rather than emptied when they are
     * permanently deleted: unlike a payment, this row is not part of the studio's accounts —
     * it is the member's identity at a third party, which is the one thing
     * permanent deletion is for. `member-tables.ts` says so in the one list
     * both deletion and export read.
     */
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    /** The account this Customer exists on; NULL is the platform's own. */
    providerAccountId: text('provider_account_id'),
    /** The Customer id itself — `cus_…`. Never reused across accounts. */
    customerId: text('customer_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    clientIdFkIdx: index('payment_customers_client_id_fk_idx').on(table.clientId),
    /**
     * One Customer per member per account — the constraint the whole design
     * rests on, because a second row would silently split one member's cards
     * into two piles and show them half of their own wallet.
     *
     * `NULLS NOT DISTINCT` is load-bearing, and is written out in the migration
     * because Drizzle cannot express it: Postgres treats NULLs as distinct in a
     * unique index by default, and the platform account — the only case until
     * studios supplied credentials of their own, and still the case for the
     * older rows — *is* the NULL. Without it the constraint would not
     * have held for exactly those rows.
     */
    memberAccountUnique: uniqueIndex('payment_customers_member_account_unique').on(
      table.tenantId,
      table.clientId,
      table.providerAccountId,
    ),
  }),
)

/**
 * A Receipt: the studio's own record of one completed Purchase, issued
 * by `services/receipts` in the transaction that settles it. One per Purchase,
 * ever — `purchase_id` is unique per Tenant, which is what stops a webhook
 * redelivery or the confirmation page's fallback from issuing a second.
 *
 * **A snapshot, never recomputed.** Everything a Receipt shows is copied onto
 * it at issue: the studio's name, the member's name and email, the lines, the
 * totals and the payments. Nothing is joined from the catalogue, the member or
 * the settings when it is read later, so a renamed package or a member's new
 * name never rewrites a Receipt already issued.
 *
 * Written once. The only later change is `refunded_at`, and the redaction a
 * member's permanent deletion requires (`client_id`, `buyer_name`,
 * `buyer_email` emptied; the amounts are the studio's accounts and stay).
 */
export const receipts = pgTable(
  'receipts',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    purchaseId: uuid('purchase_id')
      .notNull()
      .references(() => purchases.id, { onDelete: 'restrict' }),
    // Nullable for permanent deletion only, as on `purchases`.
    clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }),
    /** The studio's own sequence: 1, 2, 3… with no gaps (`receipt_counters`). */
    number: integer('number').notNull(),
    /** The number as issued, prefix and all (`R-000123`), so a later prefix change renumbers nothing. */
    displayNumber: text('display_number').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    // The seller, as of issue. The rest are the studio's Business details,
    // which the studio sets. The Business name is null on a
    // Receipt issued before the Business name existed.
    sellerName: text('seller_name').notNull(),
    sellerBusinessName: text('seller_business_name'),
    sellerRegistrationNumber: text('seller_registration_number'),
    sellerAddress: text('seller_address'),
    sellerFooter: text('seller_footer'),
    /**
     * The studio's contact email: its reply-to address as of issue.
     * Null where it had none, and on every Receipt issued before the Receipt
     * carried one.
     */
    sellerEmail: text('seller_email'),
    // The buyer, as of issue.
    buyerName: text('buyer_name'),
    buyerEmail: text('buyer_email'),
    /**
     * Bill to: the Purchase's `bill_to`, as of issue. Null on a Receipt
     * whose Purchase chose no Billing details — a trial's that named none, one
     * issued before Billing details existed, a backfilled one, the webhook
     * fallback's — which names the buyer by their name and email alone.
     */
    billTo: jsonb('bill_to').$type<BillingAddress>(),
    kind: purchaseKindEnum('kind').notNull(),
    lines: jsonb('lines').$type<PurchaseLine[]>().notNull(),
    /** What the lines cost before anything was taken off: the sum of quantity × List Price. */
    subtotalSgd: numeric('subtotal_sgd', { precision: 10, scale: 2 }).notNull(),
    discountSgd: numeric('discount_sgd', { precision: 10, scale: 2 }).notNull(),
    /** The Purchase's frozen total: what the member was charged. No tax is added to it or derived from it. */
    totalSgd: numeric('total_sgd', { precision: 10, scale: 2 }).notNull(),
    /** Every payment that paid it; empty for a $0 Purchase. */
    payments: jsonb('payments').$type<ReceiptPayment[]>().notNull().default(sql`'[]'::jsonb`),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
  },
  table => ({
    purchaseIdFkIdx: index('receipts_purchase_id_fk_idx').on(table.purchaseId),
    clientIdFkIdx: index('receipts_client_id_fk_idx').on(table.clientId),
    purchaseUnique: uniqueIndex('receipts_purchase_unique').on(table.tenantId, table.purchaseId),
    numberUnique: uniqueIndex('receipts_number_unique').on(table.tenantId, table.number),
    displayNumberUnique: uniqueIndex('receipts_display_number_unique').on(table.tenantId, table.displayNumber),
    clientIssuedIdx: index('receipts_client_issued_idx').on(table.tenantId, table.clientId, table.issuedAt),
    // The studio's list, newest first, a page at a time.
    issuedIdx: index('receipts_issued_idx').on(table.tenantId, table.issuedAt, table.number),
  }),
)

/**
 * The next Receipt number, one row per studio. Taken under a row lock
 * (`SELECT … FOR UPDATE`) in the transaction that issues the Receipt, so two
 * settlements at once cannot share a number and a delivery that rolls back
 * hands its number back. Not a Postgres sequence: a sequence is not per
 * Tenant, and it leaves a gap on every rollback.
 *
 * Written the first time a studio issues one. A studio restored from its
 * archive brings its row along, so numbering carries on where it left off.
 */
export const receiptCounters = pgTable('receipt_counters', {
  tenantId: tenantIdColumn().primaryKey(),
  nextNumber: integer('next_number').notNull().default(1),
})
