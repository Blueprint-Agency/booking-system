import { pgTable, uuid, text, timestamp, integer, numeric, boolean, index, uniqueIndex, check, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenantIdColumn } from './tenancy'
import { clients, staffUsers } from './identity'
import { classes, workshops, workshopTiers, ptSessions } from './schedule'
import { clientPackages, promoCodes, promotions } from './packages'
// See the note on the same import in `./packages` — the cycle is deliberate and
// every reference across it is lazy.
import { purchases } from './ledger'
import {
  bookingKindEnum,
  bookingStateEnum,
  bookingSeatEnum,
  bookingSourceEnum,
  refundOutcomeEnum,
  saleProcessorEnum,
  checkinStateEnum,
  cancellationKindEnum,
  cancellationSourceEnum,
  checkinMethodEnum,
  waitlistStatusEnum,
  bookingStatusEnum,
  bookingChangeMethodEnum,
  bookingChangeActorEnum,
} from '../enums'

export const bookings = pgTable(
  'bookings',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    kind: bookingKindEnum('kind').notNull(),
    classId: uuid('class_id').references(() => classes.id, { onDelete: 'restrict' }),
    workshopId: uuid('workshop_id').references(() => workshops.id, { onDelete: 'restrict' }),
    workshopTierId: uuid('workshop_tier_id').references(() => workshopTiers.id, { onDelete: 'restrict' }),
    ptSessionId: uuid('pt_session_id').references(() => ptSessions.id, { onDelete: 'restrict' }),
    clientPackageId: uuid('client_package_id').references(() => clientPackages.id, {
      onDelete: 'restrict',
    }),
    // Frozen at purchase when a workshop promotion resolved. Null for class/PT bookings
    // (where the promotion already froze onto the client_packages row used to book).
    appliedPromotionId: uuid('applied_promotion_id').references(() => promotions.id, {
      onDelete: 'restrict',
    }),
    // The Promo Code the member typed, frozen beside the Promotion (§11). The
    // money taken off is frozen on the Redemption row; only the identifier lands
    // here, because staff may edit the label later.
    appliedPromoCodeId: uuid('applied_promo_code_id').references(() => promoCodes.id, {
      onDelete: 'restrict',
    }),
    state: bookingStateEnum('state').notNull().default('confirmed'),
    // The seat a class booking holds (spec-waitlist.md §2). Counted only by
    // `services/bookings/seats.ts`. The default is the backfill: every class
    // booking made before seats existed came through the member route.
    seat: bookingSeatEnum('seat').notNull().default('online'),
    // How the booking reached the studio. A ClassPass booking was paid
    // for by ClassPass: no package, no credits, no money here.
    source: bookingSourceEnum('source').notNull().default('direct'),
    // ClassPass's own reservation ID, on a ClassPass booking only. Unique within
    // the Tenant, so the same ClassPass reservation books once.
    classpassReservationId: text('classpass_reservation_id'),
    // When an Admin confirmed they have seen this ClassPass booking, and who.
    // The import books straight onto the roster; until confirmed it is listed as
    // New on the ClassPass page. One booked from ClassPass review is confirmed by
    // the Admin who booked it. Null on every other booking.
    classpassConfirmedAt: timestamp('classpass_confirmed_at', { withTimezone: true }),
    classpassConfirmedByStaffId: uuid('classpass_confirmed_by_staff_id').references(() => staffUsers.id, {
      onDelete: 'restrict',
    }),
    // Workshop money, frozen at purchase (§15). Required for kind = 'workshop',
    // null for every other kind — class and PT bookings are paid for by a package
    // and their money stays on the client_packages row. A free workshop records a
    // list price with zero paid, same as a comp grant. Money off is derived.
    listPriceSgd: numeric('list_price_sgd', { precision: 10, scale: 2 }),
    amountPaidSgd: numeric('amount_paid_sgd', { precision: 10, scale: 2 }),
    creditsOrSessionsUsed: integer('credits_or_sessions_used'),
    refundOutcome: refundOutcomeEnum('refund_outcome').notNull().default('n_a'),
    checkInState: checkinStateEnum('check_in_state').notNull().default('pending'),
    qrToken: text('qr_token').notNull(),
    code: text('code').notNull(),
    /**
     * The sale that bought this seat — set only on a workshop booking,
     * whose booking IS the purchase. A class or PT booking is paid for by a
     * plan, so its money hangs off `client_package_id` and this stays null,
     * exactly as the payment intent it replaces did.
     */
    purchaseId: uuid('purchase_id').references((): AnyPgColumn => purchases.id, {
      onDelete: 'restrict',
    }),
    /**
     * Who **Processed** the sale, on a workshop place with no Purchase (imported, or from
     * before every sale had one). With one, `purchases` says it.
     */
    processedBy: saleProcessorEnum('processed_by'),
    processedByStaffId: uuid('processed_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    bookedAt: timestamp('booked_at', { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    // When the studio last changed the start time of the class under this
    // confirmed booking. Set, the member may cancel free until the class starts,
    // outside the Cancellation Cap (`services/policy/evaluate-cancellation.ts`),
    // and it is never cleared. Null on every other booking, one made after the
    // change and a ClassPass one included.
    classMovedAt: timestamp('class_moved_at', { withTimezone: true }),
  },
  table => ({
    // Each foreign key's own index, for the lookup deleting its parent makes
    // (test/foreign-key-indexes.test.ts); the query indexes below lead with
    // tenant_id and cannot serve it. Those a class booking leaves null, nearly
    // every row, hold only the rows that have one: a class booking then writes
    // seven index entries fewer, and a read by workshop or private session
    // does not walk past the nulls.
    appliedPromoCodeIdFkIdx: index('bookings_applied_promo_code_id_fk_idx')
      .on(table.appliedPromoCodeId)
      .where(sql`${table.appliedPromoCodeId} IS NOT NULL`),
    appliedPromotionIdFkIdx: index('bookings_applied_promotion_id_fk_idx')
      .on(table.appliedPromotionId)
      .where(sql`${table.appliedPromotionId} IS NOT NULL`),
    classIdFkIdx: index('bookings_class_id_fk_idx').on(table.classId),
    classpassConfirmedByStaffIdFkIdx: index('bookings_classpass_confirmed_by_staff_id_fk_idx')
      .on(table.classpassConfirmedByStaffId)
      .where(sql`${table.classpassConfirmedByStaffId} IS NOT NULL`),
    clientIdFkIdx: index('bookings_client_id_fk_idx').on(table.clientId),
    clientPackageIdFkIdx: index('bookings_client_package_id_fk_idx').on(table.clientPackageId),
    ptSessionIdFkIdx: index('bookings_pt_session_id_fk_idx')
      .on(table.ptSessionId)
      .where(sql`${table.ptSessionId} IS NOT NULL`),
    purchaseIdFkIdx: index('bookings_purchase_id_fk_idx')
      .on(table.purchaseId)
      .where(sql`${table.purchaseId} IS NOT NULL`),
    processedByStaffIdFkIdx: index('bookings_processed_by_staff_id_fk_idx')
      .on(table.processedByStaffId)
      .where(sql`${table.processedByStaffId} IS NOT NULL`),
    // A staff member is named exactly when one processed it.
    processedByShape: check(
      'bookings_processed_by_shape',
      sql`(${table.processedBy} IS NOT DISTINCT FROM 'staff') = (${table.processedByStaffId} IS NOT NULL)`,
    ),
    workshopIdFkIdx: index('bookings_workshop_id_fk_idx')
      .on(table.workshopId)
      .where(sql`${table.workshopId} IS NOT NULL`),
    workshopTierIdFkIdx: index('bookings_workshop_tier_id_fk_idx')
      .on(table.workshopTierId)
      .where(sql`${table.workshopTierId} IS NOT NULL`),
    clientBookedIdx: index('bookings_client_booked_idx').on(table.tenantId, table.clientId, table.bookedAt),
    classStateIdx: index('bookings_class_state_idx').on(table.tenantId, table.classId, table.state),
    // Scoped to the Tenant, like every other index here. A booking reference and
    // a QR token identify a booking *within a studio* — they are shown to that
    // studio's members and scanned at that studio's door, and every query for
    // them already runs inside `withTenant`. Platform-wide they would make two
    // studios share one namespace of short codes: a collision in one studio's
    // generator becomes a failure in another's, and a studio's archive could
    // never be restored beside the studio it came from.
    qrTokenUnique: uniqueIndex('bookings_qr_token_unique').on(table.tenantId, table.qrToken),
    codeUnique: uniqueIndex('bookings_code_unique').on(table.tenantId, table.code),
    // The rows check-in is still waiting for, by class. An enum goes in the
    // index's `where`, never among its columns: Postgres does not trust an enum
    // comparison to run ahead of a Row-Level Security policy, so for the app's
    // role such a column never narrows a lookup.
    checkInPendingIdx: index('bookings_check_in_pending_idx')
      .on(table.tenantId, table.classId)
      .where(sql`${table.checkInState} = 'pending'`),
    // One booking per Purchase — the index that decides a redelivery race.
    // Partial: only a workshop booking
    // is a purchase of its own, so every other booking leaves it null.
    purchaseUnique: uniqueIndex('bookings_purchase_unique')
      .on(table.tenantId, table.purchaseId)
      .where(sql`${table.purchaseId} IS NOT NULL`),
    // One booking per ClassPass reservation in a studio: what settles the same
    // reservation arriving twice. Another studio's reservations are its own.
    classpassReservationUnique: uniqueIndex('bookings_classpass_reservation_unique')
      .on(table.tenantId, table.classpassReservationId)
      .where(sql`${table.classpassReservationId} IS NOT NULL`),
    // A ClassPass booking is a class seat ClassPass paid for: it carries its
    // reservation ID and no package. Only a ClassPass booking carries one.
    classpassShape: check(
      'bookings_classpass_shape',
      sql`(${table.source} = 'classpass') = (${table.classpassReservationId} IS NOT NULL)
        AND (${table.source} <> 'classpass' OR (${table.kind} = 'class' AND ${table.clientPackageId} IS NULL))`,
    ),
    kindFkClass: check(
      'bookings_kind_class_fk',
      sql`${table.kind} <> 'class' OR (${table.classId} IS NOT NULL AND ${table.workshopId} IS NULL AND ${table.ptSessionId} IS NULL)`,
    ),
    kindFkWorkshop: check(
      'bookings_kind_workshop_fk',
      sql`${table.kind} <> 'workshop' OR (${table.workshopId} IS NOT NULL AND ${table.workshopTierId} IS NOT NULL AND ${table.classId} IS NULL AND ${table.ptSessionId} IS NULL)`,
    ),
    kindFkPt: check(
      'bookings_kind_pt_fk',
      sql`${table.kind} <> 'pt' OR (${table.ptSessionId} IS NOT NULL AND ${table.classId} IS NULL AND ${table.workshopId} IS NULL)`,
    ),
    kindMoney: check(
      'bookings_kind_money',
      sql`(${table.kind} = 'workshop' AND ${table.listPriceSgd} IS NOT NULL AND ${table.amountPaidSgd} IS NOT NULL)
        OR (${table.kind} <> 'workshop' AND ${table.listPriceSgd} IS NULL AND ${table.amountPaidSgd} IS NULL)`,
    ),
  }),
)

export const cancellations = pgTable(
  'cancellations',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'restrict' }),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    kind: cancellationKindEnum('kind').notNull(),
    source: cancellationSourceEnum('source').notNull(),
    // The staff member who cancelled (source admin or instructor); null for a
    // member's own cancel, a `system` one, and every row written before cancellations recorded who.
    cancelledByStaffId: uuid('cancelled_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    wasWithinWindow: boolean('was_within_window').notNull(),
    wasWithinCap: boolean('was_within_cap').notNull(),
    refundFired: boolean('refund_fired').notNull(),
    // Whether the cancel stands as a Late cancel: the credit was kept, or, with
    // none spent, the member cancelled late or staff recorded it as one. Staff
    // returning the credit clears it. Null on a row written before it existed,
    // which is read from the outcome instead (`services/bookings/status.ts`).
    lateCancel: boolean('late_cancel'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }).notNull(),
  },
  table => ({
    bookingIdFkIdx: index('cancellations_booking_id_fk_idx').on(table.bookingId),
    clientIdFkIdx: index('cancellations_client_id_fk_idx').on(table.clientId),
    cancelledByStaffIdFkIdx: index('cancellations_cancelled_by_staff_id_fk_idx').on(table.cancelledByStaffId),
    clientCancelledIdx: index('cancellations_client_cancelled_idx').on(table.tenantId, table.clientId, table.cancelledAt),
  }),
)

export const checkIns = pgTable(
  'check_ins',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'restrict' }),
    checkedInAt: timestamp('checked_in_at', { withTimezone: true }).notNull().defaultNow(),
    checkedInByStaffId: uuid('checked_in_by_staff_id')
      .notNull()
      .references(() => staffUsers.id, { onDelete: 'restrict' }),
    method: checkinMethodEnum('method').notNull(),
  },
  table => ({
    checkedInByStaffIdFkIdx: index('check_ins_checked_in_by_staff_id_fk_idx').on(table.checkedInByStaffId),
    tenantIdFkIdx: index('check_ins_tenant_id_fk_idx').on(table.tenantId),
    bookingUnique: uniqueIndex('check_ins_booking_unique').on(table.bookingId),
  }),
)

/**
 * A class or private session booking's **Status history**: every change of its
 * status, whoever or whatever made it, in the order they happened. `check_ins`
 * loses a mark that is taken back and `audit_log` says only which route was
 * called, so neither can answer "who changed this, from what?".
 *
 * `services/bookings/status-history.ts` is the only writer, in the same
 * transaction as the change, and rows are never edited. A booking made before
 * the table existed has no first row; the read then says what the booking's
 * other rows still show, and nothing more.
 */
export const bookingStatusChanges = pgTable(
  'booking_status_changes',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // Cascade, unlike `check_ins`: the history is the booking's own and goes
    // with it, and a build rolled back to before this table still deletes a
    // member's bookings without knowing to clear it.
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    /** Null on the row that made the booking. */
    fromStatus: bookingStatusEnum('from_status'),
    toStatus: bookingStatusEnum('to_status').notNull(),
    method: bookingChangeMethodEnum('method').notNull(),
    actor: bookingChangeActorEnum('actor').notNull(),
    /** Who, when `actor` is `staff` and the change knew them. */
    actedByStaffId: uuid('acted_by_staff_id').references(() => staffUsers.id, { onDelete: 'restrict' }),
    // The statement's time, as `credit_movements` keeps it: one transaction can
    // write two changes to one booking, and the history orders them by this.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  table => ({
    // Serves the foreign key and the read of one booking's, or a roster's, history.
    bookingCreatedIdx: index('booking_status_changes_booking_created_idx').on(table.bookingId, table.createdAt),
    actedByStaffIdFkIdx: index('booking_status_changes_acted_by_staff_id_fk_idx').on(table.actedByStaffId),
    tenantIdFkIdx: index('booking_status_changes_tenant_id_fk_idx').on(table.tenantId),
  }),
)

/**
 * The last time the desk refused a booking's QR or typed code, for the member's
 * open QR to read (`services/bookings/scan-result.ts`). One row a booking,
 * overwritten by the next refusal. Kept apart from the booking, which a refused
 * scan leaves as it was.
 */
export const scanRefusals = pgTable(
  'scan_refusals',
  {
    tenantId: tenantIdColumn(),
    bookingId: uuid('booking_id')
      .primaryKey()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    /** The refusal's error code (`shared/error-codes.ts`). */
    code: text('code').notNull(),
    refusedAt: timestamp('refused_at', { withTimezone: true }).notNull(),
  },
  table => ({
    tenantIdFkIdx: index('scan_refusals_tenant_id_fk_idx').on(table.tenantId),
  }),
)

/**
 * A member's place in a class's waitlist (spec-waitlist.md §3). Not a booking:
 * it holds no seat and has spent nothing. The line is the `waiting` rows of one
 * class ordered by `(joined_at, id)`; a position is counted at read time and
 * never stored. `services/waitlist/` is the only writer.
 */
export const waitlistEntries = pgTable(
  'waitlist_entries',
  {
    tenantId: tenantIdColumn(),
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    classId: uuid('class_id')
      .notNull()
      .references(() => classes.id, { onDelete: 'restrict' }),
    status: waitlistStatusEnum('status').notNull().default('waiting'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the entry left `waiting`. */
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /** The booking a promotion made. Set only on `promoted`. */
    bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'restrict' }),
    /** Who resolved it, for the audit trail: `system`, `client`, or a staff id. */
    resolvedBy: text('resolved_by'),
    /**
     * Set on a ClassPass waiting entry: a ClassPass booking that found the
     * class full and was put in its line instead. ClassPass's reservation ID,
     * which the booking it becomes on promotion carries. Null on a member's own.
     */
    classpassReservationId: text('classpass_reservation_id'),
  },
  table => ({
    // One live ClassPass waiting entry per reservation in a studio.
    classpassReservationUnique: uniqueIndex('waitlist_entries_classpass_reservation_unique')
      .on(table.tenantId, table.classpassReservationId)
      .where(sql`${table.status} = 'waiting' AND ${table.classpassReservationId} IS NOT NULL`),
    bookingIdFkIdx: index('waitlist_entries_booking_id_fk_idx').on(table.bookingId),
    classIdFkIdx: index('waitlist_entries_class_id_fk_idx').on(table.classId),
    clientIdFkIdx: index('waitlist_entries_client_id_fk_idx').on(table.clientId),
    classLineIdx: index('waitlist_entries_class_line_idx').on(table.tenantId, table.classId, table.status, table.joinedAt),
    clientIdx: index('waitlist_entries_client_idx').on(table.tenantId, table.clientId, table.status),
    // One place in a class's line per member. Partial: the same member may have
    // left, been removed or been promoted before and join again.
    oneWaitingUnique: uniqueIndex('waitlist_entries_one_waiting_unique')
      .on(table.tenantId, table.classId, table.clientId)
      .where(sql`${table.status} = 'waiting'`),
    promotedHasBooking: check(
      'waitlist_entries_promoted_booking',
      sql`(${table.status} = 'promoted') = (${table.bookingId} IS NOT NULL)`,
    ),
  }),
)
