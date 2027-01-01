import {
  pgTable,
  uuid,
  text,
  timestamp,
  integer,
  numeric,
  bigserial,
  index,
  uniqueIndex,
  check,
  boolean,
  primaryKey,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenantIdColumn } from './tenancy'
import { clients, staffUsers } from './identity'
import { entities, locations } from './catalog'
// A cycle on purpose: `ledger` already points here, and now a plan points back
// at the sale that bought it. Every reference across the pair is a lazy
// callback, so whichever module the loader reaches first finishes without
// dereferencing the other.
import { purchases } from './ledger'
import {
  classPackageKindEnum,
  ptSessionTypeEnum,
  packageStatusEnum,
  clientPackageKindEnum,
  promotionParentEnum,
  promotionKindEnum,
  promotionStatusEnum,
  promoCodeKindEnum,
  promoCodeStatusEnum,
  promoCodeProductEnum,
  promoCodeRedemptionStatusEnum,
  saleProcessorEnum,
} from '../enums'

// ---------- class_packages (admin catalogue, §4d, §5) ----------

export const classPackages = pgTable(
  'class_packages',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // The Entity this package is sold under (be/CONTEXT.md § Entity). Nullable
    // only for this deploy (migrations/README.md rule 0): the services and the
    // admin routes always fill it, and the backfill put every existing package
    // in its studio's first Entity. A package a member holds has no column of
    // its own: it reads this one through `source_*_package_id`, so moving the
    // package moves what every member holds with it.
    entityId: uuid('entity_id').references(() => entities.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    description: text('description'),
    kind: classPackageKindEnum('kind').notNull(),
    // **Trial** (be/CONTEXT.md § Trial): a package of its kind, for members new
    // to that type in its Entity, once each. Set when the package is made and
    // never edited. A Credit Bundle trial is a `credit_bundle` with this ticked
    // (kind `trial` was retired by migrations 0151 and 0152). Read trial-ness
    // from this column, and the shape from `kind`.
    isTrial: boolean('is_trial').notNull().default(false),
    credits: integer('credits'),
    validityDays: integer('validity_days'),
    // Duration is whole calendar months (spec §4). A 6-month plan activated on
    // 15 Jan ends 15 Jul, not 180 days later.
    durationMonths: integer('duration_months'),
    priceSgd: numeric('price_sgd', { precision: 10, scale: 2 }).notNull(),
    status: packageStatusEnum('status').notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  table => ({
    entityIdFkIdx: index('class_packages_entity_id_fk_idx').on(table.entityId),
    statusKindIdx: index('class_packages_status_kind_idx').on(table.tenantId, table.status, table.kind),
    deletedIdx: index('class_packages_deleted_idx').on(table.tenantId, table.deletedAt),
    // Kind-specific column requirements per §4d:
    //  - credit_bundle → credits NOT NULL, validity_days NOT NULL, duration_months NULL
    //  - unlimited     → credits NULL, validity_days NULL, duration_months NOT NULL
    // A Credit Bundle trial is a credit_bundle, so its validity is REQUIRED too
    // (spec §3): a null expiry means Dormant, which only an Unlimited Plan can be.
    kindFields: check(
      'class_packages_kind_fields',
      sql`
        (${table.kind} = 'credit_bundle'
          AND ${table.credits} IS NOT NULL
          AND ${table.validityDays} IS NOT NULL
          AND ${table.durationMonths} IS NULL)
        OR
        (${table.kind} = 'unlimited'
          AND ${table.credits} IS NULL
          AND ${table.validityDays} IS NULL
          AND ${table.durationMonths} IS NOT NULL)
      `,
    ),
  }),
)

// ---------- pt_packages (§6) ----------

export const ptPackages = pgTable(
  'pt_packages',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // The Entity this package is sold under; see `class_packages.entity_id`.
    entityId: uuid('entity_id').references(() => entities.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    description: text('description'),
    sessionType: ptSessionTypeEnum('session_type').notNull(),
    // **Trial**: see `class_packages.is_trial`. A PT trial is a 1on1 or 2on1
    // package like any other, sold once to a member new to that type.
    isTrial: boolean('is_trial').notNull().default(false),
    numSessions: integer('num_sessions').notNull(),
    // **Instructor-Bound**: a member buying this package must choose one active
    // instructor at checkout, and the purchase lands tied to them. The flag
    // lives on the catalogue only — the purchased row records the instructor
    // chosen and not the flag, so an admin can bind an open package later
    // without a second copy of "is this bound" going stale. Editing it here
    // moves future sales and never a package already sold.
    instructorBound: boolean('instructor_bound').notNull().default(false),
    // How long a purchase of this package lasts, in days — the admin sets it,
    // exactly as they do on a Credit Bundle. Required, because "never expires"
    // has left the domain: a null expiry means Dormant and only an Unlimited
    // Plan can be that. Every row existing before `0044` was backfilled with the
    // 365 the deleted global constant had been silently applying.
    validityDays: integer('validity_days').notNull(),
    priceSgd: numeric('price_sgd', { precision: 10, scale: 2 }).notNull(),
    status: packageStatusEnum('status').notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  table => ({
    tenantIdFkIdx: index('pt_packages_tenant_id_fk_idx').on(table.tenantId),
    entityIdFkIdx: index('pt_packages_entity_id_fk_idx').on(table.entityId),
    validityPositive: check(
      'pt_packages_validity_days_positive',
      sql`${table.validityDays} > 0`,
    ),
  }),
)

// ---------- promotions (§4d) — polymorphic ----------
// Parent table varies (class_packages | pt_packages | workshops), so parent_id has NO DB FK —
// referential integrity enforced at app layer (purchase service). Best-price-wins resolved
// at purchase time across in-window promotions; winning row frozen onto client_packages /
// bookings via `applied_promotion_id`.
export const promotions = pgTable(
  'promotions',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    parentType: promotionParentEnum('parent_type').notNull(),
    parentId: uuid('parent_id').notNull(),
    label: text('label').notNull(),
    kind: promotionKindEnum('kind').notNull(),
    percentOff: integer('percent_off'),
    specialPriceSgd: numeric('special_price_sgd', { precision: 10, scale: 2 }),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    status: promotionStatusEnum('status').notNull().default('active'),
    // bigserial for deterministic tie-break when two promotions yield identical effective
    // prices — lowest sort_id wins (per fe-client-features.md §6.1).
    sortId: bigserial('sort_id', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdByStaffId: uuid('created_by_staff_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
  },
  table => ({
    createdByStaffIdFkIdx: index('promotions_created_by_staff_id_fk_idx').on(table.createdByStaffId),
    // Primary in-window lookup at purchase time.
    parentLookupIdx: index('promotions_parent_lookup_idx').on(
      table.tenantId,
      table.parentType,
      table.parentId,
      table.status,
      table.startsAt,
      table.endsAt,
    ),
    sortIdx: index('promotions_sort_idx').on(table.tenantId, table.sortId),
    endsAfterStarts: check(
      'promotions_ends_after_starts',
      sql`${table.endsAt} > ${table.startsAt}`,
    ),
    kindFields: check(
      'promotions_kind_fields',
      sql`
        (${table.kind} = 'percent'
          AND ${table.percentOff} IS NOT NULL
          AND ${table.percentOff} BETWEEN 1 AND 99
          AND ${table.specialPriceSgd} IS NULL)
        OR
        (${table.kind} = 'special_price'
          AND ${table.specialPriceSgd} IS NOT NULL
          AND ${table.percentOff} IS NULL)
      `,
    ),
  }),
)

// ---------- promo_codes (spec-pre-launch-batch.md §9) ----------
// A Promo Code is typed by the member, reaches across products and is capped.
// A Promotion (above) applies itself to one product inside a window. The two
// share a shape and nothing else, so they get separate tables rather than one
// table with a nullable code column every query would have to filter on.
//
// No `starts_at`: a code does nothing until someone hands it out, and
// `archived` already covers "made, not yet running".
export const promoCodes = pgTable(
  'promo_codes',
  {
    // `NOT NULL` ahead of the contract step, which turns the column on
    // every other table. Here it is load-bearing *now*: uniqueness of a code's
    // text is `(tenant_id, code)`, and Postgres treats NULLs as distinct — so a
    // nullable column would mean two rows could both be `SUMMER` and neither
    // would be found by the `(tenant_id, code)` lookup that redeems them.
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // Stored normalised — trimmed and upper-cased. Generated and custom codes
    // share one namespace per Tenant behind one unique index, so a custom code
    // cannot collide with a generated one by construction.
    code: text('code').notNull(),
    label: text('label').notNull(),
    kind: promoCodeKindEnum('kind').notNull(),
    percentOff: integer('percent_off'),
    amountOffSgd: numeric('amount_off_sgd', { precision: 10, scale: 2 }),
    /** null means uncapped. */
    maxRedemptions: integer('max_redemptions'),
    /** null means never expires. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** true means no promo_code_products rows — enforced in the service, not here. */
    appliesToAll: boolean('applies_to_all').notNull().default(false),
    status: promoCodeStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdByStaffId: uuid('created_by_staff_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
  },
  table => ({
    createdByStaffIdFkIdx: index('promo_codes_created_by_staff_id_fk_idx').on(table.createdByStaffId),
    // Unique per **Tenant**, not per platform. A global index would have let
    // whichever studio claimed SUMMER first keep every other studio off the
    // word — and the collision error would have told them it was taken.
    codeUnique: uniqueIndex('promo_codes_tenant_code_unique').on(table.tenantId, table.code),
    kindFields: check(
      'promo_codes_kind_fields',
      sql`
        (${table.kind} = 'percent'
          AND ${table.percentOff} IS NOT NULL
          AND ${table.percentOff} BETWEEN 1 AND 99
          AND ${table.amountOffSgd} IS NULL)
        OR
        (${table.kind} = 'amount'
          AND ${table.amountOffSgd} IS NOT NULL
          AND ${table.amountOffSgd} > 0
          AND ${table.percentOff} IS NULL)
      `,
    ),
    codeFormat: check('promo_codes_code_format', sql`${table.code} ~ '^[A-Z0-9-]{3,24}$'`),
    maxPositive: check(
      'promo_codes_max_positive',
      sql`${table.maxRedemptions} IS NULL OR ${table.maxRedemptions} > 0`,
    ),
  }),
)

// ---------- promo_code_products (scope rows) ----------
// `product_id` carries NO foreign key, exactly like promotions.parent_id — the
// parent table varies, so referential integrity sits in the service layer.
// Scoping is at workshop level, never workshop tier. Corporate packages are
// absent from the enum entirely: corporate is direct-pay and not scopable.
export const promoCodeProducts = pgTable(
  'promo_code_products',
  {
    tenantId: tenantIdColumn(),
    promoCodeId: uuid('promo_code_id')
      .notNull()
      .references(() => promoCodes.id, { onDelete: 'cascade' }),
    productType: promoCodeProductEnum('product_type').notNull(),
    productId: uuid('product_id').notNull(),
  },
  table => ({
    tenantIdFkIdx: index('promo_code_products_tenant_id_fk_idx').on(table.tenantId),
    pk: primaryKey({
      name: 'promo_code_products_pkey',
      columns: [table.promoCodeId, table.productType, table.productId],
    }),
  }),
)

// ---------- promo_code_redemptions ----------
// One member's single use of one Promo Code. Held when their checkout begins,
// Consumed when payment succeeds. A used place is
// `status = 'consumed' OR held_until > now()`, so an abandoned Hold stops
// counting on its own — nothing sweeps it.
export const promoCodeRedemptions = pgTable(
  'promo_code_redemptions',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    promoCodeId: uuid('promo_code_id')
      .notNull()
      .references(() => promoCodes.id, { onDelete: 'restrict' }),
    // Null once the member is permanently deleted; the money taken off stays.
    clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }),
    status: promoCodeRedemptionStatusEnum('status').notNull(),
    /** When the Hold lapses. Set to the payment session's own expiry. */
    heldUntil: timestamp('held_until', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    /** null on a $0 grant, which skips the payment provider entirely. */
    stripePaymentIntentId: text('stripe_payment_intent_id'),
    /** The money actually taken off, frozen. */
    discountSgd: numeric('discount_sgd', { precision: 10, scale: 2 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  table => ({
    clientIdFkIdx: index('promo_code_redemptions_client_id_fk_idx').on(table.clientId),
    tenantIdFkIdx: index('promo_code_redemptions_tenant_id_fk_idx').on(table.tenantId),
    // The unique index below leaves refunded Redemptions out, so it cannot find
    // every one a Promo Code has.
    promoCodeIdFkIdx: index('promo_code_redemptions_promo_code_id_fk_idx').on(table.promoCodeId),
    // The one-use-per-member rule. It also makes the Hold idempotent: a member
    // who abandons and retries updates their own row. It is **partial** (§14):
    // a refunded Redemption is not deleted — the ledger is the only evidence of
    // a buy-refund-buy loop — so it must sit outside the index for the member to
    // be able to use the code again.
    oncePerClient: uniqueIndex('promo_code_redemptions_code_client_unique')
      .on(table.promoCodeId, table.clientId)
      .where(sql`${table.status} <> 'refunded'`),
  }),
)

// ---------- client_packages (per-client purchased instances — entitlement ledger) ----------

export const clientPackages = pgTable(
  'client_packages',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // Null once the member is permanently deleted: what was sold, and for
    // how much, stays in the studio's accounts without saying to whom.
    clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }),
    kind: clientPackageKindEnum('kind').notNull(),
    // Frozen from the catalogue package at purchase: this was sold as a trial.
    // The trial rules, the Trial Funnel, finance and the confirmation email read it.
    isTrial: boolean('is_trial').notNull().default(false),
    sourceClassPackageId: uuid('source_class_package_id').references(() => classPackages.id, {
      onDelete: 'restrict',
    }),
    sourcePtPackageId: uuid('source_pt_package_id').references(() => ptPackages.id, {
      onDelete: 'restrict',
    }),
    // Frozen at purchase time so a later change to the promotion row doesn't rewrite history (§4d).
    appliedPromotionId: uuid('applied_promotion_id').references(() => promotions.id, {
      onDelete: 'restrict',
    }),
    // The Promo Code the member typed, frozen beside the Promotion (§11). The
    // identifier and not the label, because staff may edit the label later; the
    // money taken off is frozen on the Redemption row. A denormalisation of the
    // ledger that earns its place — the payment intent is null on a $0 grant, so
    // the ledger cannot be joined back to the purchase in every case.
    appliedPromoCodeId: uuid('applied_promo_code_id').references(() => promoCodes.id, {
      onDelete: 'restrict',
    }),
    // Home Location — the one Location an Unlimited Plan covers (§1). Only an
    // Unlimited Plan carries one; every other kind is Location-agnostic.
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'restrict' }),
    // The **Bound Instructor** — the one instructor this purchased PT package's
    // sessions are with. Only a PT package can carry one, and it stays nullable
    // for PT too: "bound" means exactly "this column is filled", which is what
    // lets a package sold open be bound later without a second flag to keep in
    // step. `restrict`, because a bound package outlives its instructor's
    // archival — it stays bound and visibly so, rather than silently reopening.
    boundInstructorId: uuid('bound_instructor_id').references(() => staffUsers.id, {
      onDelete: 'restrict',
    }),
    // Frozen copy of the catalogue Duration in calendar months (§4). Frozen because
    // activation reads it later, and the live catalogue row is admin-editable.
    durationMonths: integer('duration_months'),
    // Frozen copy of the catalogue `validity_days` for every dated kind (Credit
    // Bundle, trial, PT) — the same freeze as `duration_months`, for the same
    // reason: every purchase waits Dormant until its first booking, and
    // Activation reads the length THEN, so it cannot read the live catalogue
    // row without an admin's edit silently relengthening everything sold.
    validityDays: integer('validity_days'),
    // The **Cross-Location Add-On** (§5): null means this plan Covers its Home
    // Location only; non-null means it Covers both, and the value IS what the
    // member paid. A column rather than a product, because the Add-On cannot
    // exist without a plan, booking needs no join to see it, and Add-On revenue
    // separates from plan revenue for free.
    crossLocationPaidSgd: numeric('cross_location_paid_sgd', { precision: 10, scale: 2 }),
    // What was sold, once the plan no longer says it. Both are written only by
    // the edit that would otherwise lose it (`packages/adjust.ts`), and null
    // means the live column beside it still speaks for the sale:
    //   - the Location the plan was sold at, once its Home Location has moved;
    //   - what the Add-On bought with the plan was sold at, once it came off.
    soldLocationId: uuid('sold_location_id').references(() => locations.id, { onDelete: 'restrict' }),
    soldAddOnSgd: numeric('sold_add_on_sgd', { precision: 10, scale: 2 }),
    creditsOrSessionsRemaining: integer('credits_or_sessions_remaining'),
    // Null means **Dormant** — bought, paid for, clock not started — and nothing
    // else. Every kind is Dormant at purchase; the first booking a package pays
    // for is its Activation and stamps this. It never means "never expires".
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    // The private session whose scheduling Activated this PT package
    // (be/docs/adr/0011). Only that session's in-time cancel returns the
    // package to Dormant; a later session's never does. Cleared when the
    // package goes back to Dormant, and when staff set the expiry by hand — a
    // date staff chose is not a session's to take away. Null on every
    // class-family row, on every Dormant one, and on one Activated before 0011.
    //
    // A `pt_sessions` id with no foreign key, on purpose. A session already
    // points here through its request (`pt_sessions → pt_requests →
    // client_packages`), so a key back would close a cycle, and the studio
    // archive/delete order (services/tenants/transfer-order.ts) breaks a cycle
    // by deferring every nullable reference left in the knot — `bookings`'
    // among them, which made deleting a real-sized studio null every booking
    // first. Nothing needs the key: the pointer is only ever compared with the
    // id of the session being cancelled, so one left dangling matches nothing.
    activatedByPtSessionId: uuid('activated_by_pt_session_id'),
    active: boolean('active').notNull().default(true),
    purchasedAt: timestamp('purchased_at', { withTimezone: true }).notNull().defaultNow(),
    amountPaidSgd: numeric('amount_paid_sgd', { precision: 10, scale: 2 }).notNull(),
    // List Price frozen at purchase (§15) — NOT NULL on every row including free
    // ones, so a comp grant or $0 trial reads as 100% off rather than vanishing.
    // The money off is derived (list minus paid) and never stored.
    listPriceSgd: numeric('list_price_sgd', { precision: 10, scale: 2 }).notNull(),
    // A **Complimentary Package** — given by an admin at no charge, not bought.
    // Stated rather than inferred from "paid 0", because a $0 catalogue item
    // and a Promo Code that took the price to zero are paid 0 too, and those
    // are sales. Finance reads it to keep a comp's List Price out of Gross.
    complimentary: boolean('complimentary').notNull().default(false),
    /**
     * The sale that bought this plan. A Purchase owns the money and a
     * payment is evidence of part of it, so a plan settled by two cards has one
     * pointer here rather than one per card — which is exactly what the payment
     * intent it replaces could not express.
     *
     * Nullable for the same rows the intent was nullable for, and no others: a
     * $0 trial pass, and a free package from before staff's gifts were sales
     * (or imported), are grants no sale paid for. Everything the payment
     * provider ever touched carries one, and so does every package staff add.
     */
    purchaseId: uuid('purchase_id').references((): AnyPgColumn => purchases.id, {
      onDelete: 'restrict',
    }),
    /**
     * Who **Processed** the sale, on a plan with no Purchase (imported, or from
     * before every sale had one). With one, `purchases` says it.
     */
    processedBy: saleProcessorEnum('processed_by'),
    processedByStaffId: uuid('processed_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
  },
  table => ({
    // Migration 0148 dropped the one-trial index, which was the only index
    // leading with `client_id`; this one keeps a delete of a client off a scan.
    clientIdFkIdx: index('client_packages_client_id_fk_idx').on(table.clientId),
    appliedPromoCodeIdFkIdx: index('client_packages_applied_promo_code_id_fk_idx').on(table.appliedPromoCodeId),
    appliedPromotionIdFkIdx: index('client_packages_applied_promotion_id_fk_idx').on(table.appliedPromotionId),
    boundInstructorIdFkIdx: index('client_packages_bound_instructor_id_fk_idx').on(table.boundInstructorId),
    locationIdFkIdx: index('client_packages_location_id_fk_idx').on(table.locationId),
    soldLocationIdFkIdx: index('client_packages_sold_location_id_fk_idx').on(table.soldLocationId),
    purchaseIdFkIdx: index('client_packages_purchase_id_fk_idx').on(table.purchaseId),
    processedByStaffIdFkIdx: index('client_packages_processed_by_staff_id_fk_idx')
      .on(table.processedByStaffId)
      .where(sql`${table.processedByStaffId} IS NOT NULL`),
    // A staff member is named exactly when one processed it.
    processedByShape: check(
      'client_packages_processed_by_shape',
      sql`(${table.processedBy} IS NOT DISTINCT FROM 'staff') = (${table.processedByStaffId} IS NOT NULL)`,
    ),
    sourceClassPackageIdFkIdx: index('client_packages_source_class_package_id_fk_idx').on(table.sourceClassPackageId),
    sourcePtPackageIdFkIdx: index('client_packages_source_pt_package_id_fk_idx').on(table.sourcePtPackageId),
    clientKindIdx: index('client_packages_client_kind_idx').on(table.tenantId, table.clientId, table.kind),
    clientExpiryIdx: index('client_packages_client_expiry_idx').on(table.tenantId, table.clientId, table.expiresAt),
    // What the studio sold in a period (Finance).
    purchasedIdx: index('client_packages_purchased_idx').on(table.tenantId, table.purchasedAt),
    // Who ever held a trial (the Customers page's Trials filter and its funnel).
    trialIdx: index('client_packages_trial_idx').on(table.tenantId, table.clientId).where(sql`${table.isTrial}`),
    // One plan per Purchase — the index that decides a redelivery race.
    // Partial, because a comp grant has no
    // Purchase and any number of them may exist.
    purchaseUnique: uniqueIndex('client_packages_purchase_unique')
      .on(table.tenantId, table.purchaseId)
      .where(sql`${table.purchaseId} IS NOT NULL`),
    // No "one trial per client" index: a trial is once per Entity, and a held
    // package carries no Entity of its own (it is its catalogue source's), so no
    // index can say it. `assertNoTrialInEntity` (services/packages/trial-standing.ts)
    // decides, under the member's row lock; migration 0148 dropped the index.
    // No "one Activated package per Family" index: any number of packages may
    // run at once in either Family, and the member picks the payer
    // (be/docs/adr/0010; migration 0093 dropped the two partial unique indexes).
    // A comp took no money. It may name a Purchase: a gift staff add is a S$0
    // sale with a Receipt. One from before that, or imported, names none.
    complimentaryFree: check(
      'client_packages_complimentary_free',
      sql`NOT ${table.complimentary} OR ${table.amountPaidSgd} = 0`,
    ),
    nonNegBalance: check(
      'client_packages_non_negative_balance',
      sql`${table.creditsOrSessionsRemaining} IS NULL OR ${table.creditsOrSessionsRemaining} >= 0`,
    ),
    // The folded check (§1 + §3). Strict, no grandfathering: an unusable plan is
    // impossible at the database level rather than something booking has to detect.
    // Only an Unlimited Plan carries a Location and a Duration; every other kind
    // carries a frozen `validity_days` instead. Either length is what Activation
    // reads, so a row missing its own is a package that could never start. And
    // only a PT package may name a Bound Instructor: the column IS what "bound"
    // means, so a row of any other kind carrying one would be a binding no rule
    // in the domain knows how to read. A null expiry is allowed on every kind —
    // it means Dormant, and every kind starts that way.
    kindFields: check(
      'client_packages_kind_fields',
      sql`
        (${table.kind} = 'unlimited'
          AND ${table.locationId} IS NOT NULL
          AND ${table.durationMonths} IS NOT NULL
          AND ${table.validityDays} IS NULL
          AND ${table.boundInstructorId} IS NULL)
        OR
        (${table.kind} <> 'unlimited'
          AND ${table.locationId} IS NULL
          AND ${table.durationMonths} IS NULL
          AND ${table.validityDays} IS NOT NULL
          AND ${table.crossLocationPaidSgd} IS NULL
          AND (${table.kind} = 'pt' OR ${table.boundInstructorId} IS NULL))
      `,
    ),
  }),
)

// ---------- corporate_packages (admin catalogue; surfaced to fe-client as the Corporate tab) ----------

export const corporatePackages = pgTable(
  'corporate_packages',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // The Entity this package is sold under; see `class_packages.entity_id`.
    // No member holds a corporate package as a `client_packages` row, so a move
    // strands nobody.
    entityId: uuid('entity_id').references(() => entities.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    description: text('description'),
    priceSgd: numeric('price_sgd', { precision: 10, scale: 2 }).notNull(),
    status: packageStatusEnum('status').notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdByStaffId: uuid('created_by_staff_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
  },
  table => ({
    entityIdFkIdx: index('corporate_packages_entity_id_fk_idx').on(table.entityId),
    createdByStaffIdFkIdx: index('corporate_packages_created_by_staff_id_fk_idx').on(table.createdByStaffId),
    statusIdx: index('corporate_packages_status_idx').on(table.tenantId, table.status),
    deletedIdx: index('corporate_packages_deleted_idx').on(table.tenantId, table.deletedAt),
    pricePositive: check('corporate_packages_price_positive', sql`${table.priceSgd} >= 0`),
  }),
)
