import { pgEnum } from 'drizzle-orm/pg-core'

// Tenancy — `suspended` still resolves (the frontends render a "paused" page from it);
// `archived` does not, so slug resolution treats it exactly like an unknown slug.
export const tenantStatusEnum = pgEnum('tenant_status', ['active', 'suspended', 'archived'])

// Identity
export const clientStatusEnum = pgEnum('client_status', ['active', 'suspended'])
export const clientGenderEnum = pgEnum('client_gender', ['female', 'male', 'non_binary', 'prefer_not_to_say'])
// How the member app looks for this member: their General settings.
export const clientThemeEnum = pgEnum('client_theme', ['light', 'dark'])
export const clientFontSizeEnum = pgEnum('client_font_size', ['small', 'medium', 'large'])
export const staffRoleEnum = pgEnum('staff_role', ['admin', 'instructor'])
export const staffStatusEnum = pgEnum('staff_status', ['pending', 'active', 'archived'])
// An **Instructor Permission** (be/CONTEXT.md § Staff, be/docs/adr/0012): one of
// a fixed, small set of switches an Admin sets per Instructor, each granting a
// job-shaped bundle of actions. Never gates an Admin. The list is fixed here and
// grows only by decision; a new value is an enum value plus a backfill.
// `manage_rosters` is no longer a switch: every Instructor holds it
// (be/docs/adr/0019). The value stays for stored rows and older portals.
export const instructorPermissionEnum = pgEnum('instructor_permission', [
  'schedule_classes',
  'take_pt_bookings',
  'manage_rosters',
])
export type InstructorPermission = (typeof instructorPermissionEnum.enumValues)[number]
/** The ones an Admin can switch off, and so the only ones a route may require. */
export type InstructorSwitch = Exclude<InstructorPermission, 'manage_rosters'>
/** Every Instructor Permission: what an Admin resolves to. */
export const ALL_INSTRUCTOR_PERMISSIONS: readonly InstructorPermission[] = instructorPermissionEnum.enumValues
/** What a new Instructor starts with: an Admin turns Manage PT sessions on for those who take it (be/docs/adr/0019). */
export const DEFAULT_INSTRUCTOR_PERMISSIONS: readonly InstructorPermission[] = ['schedule_classes', 'manage_rosters']
export const invitationStatusEnum = pgEnum('invitation_status', ['pending', 'accepted', 'revoked', 'expired'])

// Sign-in audit log (`auth_events`). The pools are the three Better Auth
// instances. The last four
// are a staff member's act on someone else's account, and downloading a
// member's data is one more, and permanently deleting a member another —
// the one staff act written with no subject, because the member is gone.
export const authPoolEnum = pgEnum('auth_pool', ['client', 'staff', 'platform'])
export const authEventKindEnum = pgEnum('auth_event_kind', [
  'sign_in',
  'sign_out',
  'sign_in_failed',
  'code_sent',
  'code_failed',
  'impersonation_started',
  'impersonation_ended',
  'sessions_revoked',
  'user_blocked',
  'user_unblocked',
  'invitation_resent',
  'member_data_exported',
  'member_deleted',
  // A super portal operator's own two-factor (services/auth/operator-two-factor.ts).
  'two_factor_enrolled',
  'backup_code_used',
  'backup_codes_regenerated',
  // Run on the server for a lost phone, so its row names no actor.
  'two_factor_reset',
])
export type AuthPool = (typeof authPoolEnum.enumValues)[number]
export type AuthEventKind =(typeof authEventKindEnum.enumValues)[number]

/** What a super portal session proved beyond the password. A session with neither has none. */
export const operatorSecondFactorEnum = pgEnum('operator_second_factor', ['email', 'authenticator'])
export type OperatorSecondFactor = (typeof operatorSecondFactorEnum.enumValues)[number]

// Packages
// A trial is no kind: it is the `is_trial` box on a package of one of these (be/CONTEXT.md § Trial).
export const classPackageKindEnum = pgEnum('class_package_kind', ['credit_bundle', 'unlimited'])
export const ptSessionTypeEnum = pgEnum('pt_session_type', ['1on1', '2on1'])
export const packageStatusEnum = pgEnum('package_status', ['active', 'archived'])
// Corporate purchases deliberately do NOT create a client_packages row: they carry no
// credits and the corporate_request IS the entitlement. (A 'corporate' kind here would
// pollute listClientPackages, which renders the class/PT wallet.) The purchase record is
// the corporate_request + a stripe_payments row (kind='corporate_package').
export const clientPackageKindEnum = pgEnum('client_package_kind', ['credit_bundle', 'unlimited', 'pt'])

// Promotions (§4d)
export const promotionParentEnum = pgEnum('promotion_parent', ['class_package', 'pt_package', 'workshop'])
export const promotionKindEnum = pgEnum('promotion_kind', ['percent', 'special_price'])
export const promotionStatusEnum = pgEnum('promotion_status', ['active', 'archived'])

// Promo Codes (spec-pre-launch-batch.md §9–§11). A Promo Code is typed by the
// member, reaches across products and is capped; a Promotion applies itself to
// one product inside a window. Distinct mechanisms, distinct tables, distinct
// enums — see be/CONTEXT.md § Discounts.
// No `special_price` kind: a code spans many products, so "this costs $89
// instead" cannot mean anything across them.
export const promoCodeKindEnum = pgEnum('promo_code_kind', ['percent', 'amount'])
export const promoCodeStatusEnum = pgEnum('promo_code_status', ['active', 'archived'])
export const promoCodeProductEnum = pgEnum('promo_code_product', ['class_package', 'pt_package', 'workshop'])
// held → the checkout claimed a place; consumed → payment succeeded;
// refunded → the money went back and the place is free again.
export const promoCodeRedemptionStatusEnum = pgEnum('promo_code_redemption_status', [
  'held',
  'consumed',
  'refunded',
])

// Schedule
export const lifecycleEnum = pgEnum('lifecycle', ['active', 'cancelled'])
// A class's (or Class Series') **Package rule** (be/CONTEXT.md § Package rule):
// which catalogue class packages may pay for it. `all` is the default and
// carries no list; `only` / `except` name packages in class_rule_packages /
// class_series_rule_packages.
export const packageRuleModeEnum = pgEnum('package_rule_mode', ['all', 'only', 'except'])
export type PackageRuleMode = (typeof packageRuleModeEnum.enumValues)[number]
// Class-type difficulty (§ catalog). Values mirror the fe-portal `ClassTypeDifficulty`
// union. `general` = "all levels" and is the default for existing/new types.
export const classDifficultyEnum = pgEnum('class_difficulty', [
  'general',
  'beginner',
  'intermediate',
  'advanced',
])
// Workshop / class / corporate session instructor role (§4.3)
export const workshopInstructorRoleEnum = pgEnum('workshop_instructor_role', ['main', 'supporting'])
export type WorkshopInstructorRole = (typeof workshopInstructorRoleEnum.enumValues)[number]
// `pt_session_status` enum is REMOVED — PT request states now live on pt_requests via pt_request_status.
// Lifecycle (no admin approval step — scheduling is the implicit approval):
//   pending                      — client submitted, admin hasn't scheduled yet
//   scheduled                    — admin scheduled the session (pt_session row created)
//   cancelled_before_scheduled   — cancelled while pending (by client or admin); credits refunded
//   cancelled_after_scheduled    — cancelled after scheduling (by client or admin); NO refund (v1)
//   attended                     — derived from the booking check-in; mirrored here for queue display
export const ptRequestStatusEnum = pgEnum('pt_request_status', [
  'pending',
  'scheduled',
  'cancelled_before_scheduled',
  'cancelled_after_scheduled',
  'attended',
])

// Who wrote a pt_requests row:
//   member — the member asked from their app, debiting their package at submit
//   portal — staff created a manual session; the portal wrote the request itself
//            so every session keeps one behind it. Each attendee's booking carries
//            the package that paid for their seat; the request debits nothing.
export const ptRequestOriginEnum = pgEnum('pt_request_origin', ['member', 'portal'])

// Corporate request lifecycle. Mirrors pt_request_status but simpler: corporate
// has no slots, so there's no pre/post-schedule cancel split — one `cancelled`.
//   pending    — client purchased, admin hasn't scheduled yet (negotiated via WhatsApp)
//   scheduled  — admin scheduled the corporate_session
//   cancelled  — cancelled while pending or after scheduling (by client or admin)
//   attended   — admin marked the scheduled session as delivered
export const corporateRequestStatusEnum = pgEnum('corporate_request_status', [
  'pending',
  'scheduled',
  'cancelled',
  'attended',
])

// Bookings
export const bookingKindEnum = pgEnum('booking_kind', ['class', 'workshop', 'pt'])
export const bookingStateEnum = pgEnum('booking_state', ['confirmed', 'cancelled', 'no_show'])
// Which kind of seat a class booking sits in (spec-waitlist.md §2): `online` is
// one of `capacity_online`, booked by the member (or a waitlist promotion);
// `buffer` is one of `capacity_buffer`, filled only by staff; `overbook` is an
// admin's booking past both. Workshop and PT bookings stay `online`, unread.
export const bookingSeatEnum = pgEnum('booking_seat', ['online', 'buffer', 'overbook'])
// How a booking reached the studio: `direct` through ReserveToday, the default
// (every booking made before this column was backfilled to `direct`), or
// `classpass`, a ClassPass booking: ClassPass paid for the seat, so no package
// pays and no credit is spent.
export const bookingSourceEnum = pgEnum('booking_source', ['direct', 'classpass'])
export type BookingSource = (typeof bookingSourceEnum.enumValues)[number]
// A class waitlist entry (spec-waitlist.md §3). Only `waiting` is in the line;
// every other state is how it left: booked into a seat (`promoted`), left by the
// member (`withdrawn`), taken out by staff or a class cancel (`removed`), or
// still waiting when the class started (`expired`).
export const waitlistStatusEnum = pgEnum('waitlist_status', ['waiting', 'promoted', 'withdrawn', 'removed', 'expired'])
export const refundOutcomeEnum = pgEnum('refund_outcome', [
  'credit_returned',
  'session_returned',
  'stripe_refunded',
  'forfeited',
  'n_a',
])
export const checkinStateEnum = pgEnum('checkin_state', ['pending', 'attended', 'no_show', 'n_a'])
export const cancellationKindEnum = pgEnum('cancellation_kind', ['class', 'pt'])
// `system`: the studio's machinery, not a person — a Refund's Void, a
// Complimentary Package's Remove, a Package rule change.
// `classpass`: the member cancelled on ClassPass, and ClassPass's email said so.
// Settles as a staff cancel does, with nothing to return; never a Late
// cancel, never toward the Cancellation Cap.
export const cancellationSourceEnum = pgEnum('cancellation_source', ['client', 'admin', 'instructor', 'system', 'classpass'])
export const checkinMethodEnum = pgEnum('checkin_method', ['qr', 'code', 'manual'])
export type RefundOutcome = (typeof refundOutcomeEnum.enumValues)[number]
export type CancellationSource = (typeof cancellationSourceEnum.enumValues)[number]

// A booking's Status as the attendance table shows it (be/CONTEXT.md § Booking
// status). Never stored on the booking: `services/bookings/status.ts` reads it
// from what the booking holds. Stored only in its history.
export const bookingStatusEnum = pgEnum('booking_status', ['booked', 'attended', 'no_show', 'late_cancel', 'cancelled'])
export type BookingStatus = (typeof bookingStatusEnum.enumValues)[number]
// How a status change was made: a scanned QR, a typed booking code, by a staff
// member by hand, by the client in the member app, or by the studio's machinery
// (a waitlist promotion, a Refund's Void, a ClassPass email).
export const bookingChangeMethodEnum = pgEnum('booking_change_method', ['qr', 'code', 'manual', 'client_app', 'system'])
export type BookingChangeMethod = (typeof bookingChangeMethodEnum.enumValues)[number]
export const bookingChangeActorEnum = pgEnum('booking_change_actor', ['client', 'staff', 'system'])
export type BookingChangeActor = (typeof bookingChangeActorEnum.enumValues)[number]

// Credit movements: why a package's balance moved, or — for kept,
// no_show and expired — why it did not come back. `opening` is the balance the
// history starts from, written once by migration 0103 for packages bought before it.
export const creditMovementCauseEnum = pgEnum('credit_movement_cause', [
  'opening',
  'booked',
  'returned',
  'kept',
  'no_show',
  'expired',
  'adjusted',
  'pt_requested',
  // A pending PT request's sessions coming back — returned, never "refunded" (be/CONTEXT.md § Refund).
  'pt_returned',
])
export const creditMovementActorEnum = pgEnum('credit_movement_actor', ['member', 'staff', 'system'])

// Instructor leave (docs/md/spec-instructor-leave.md)
export const leaveTypeEnum = pgEnum('leave_type', ['annual', 'medical', 'study'])
// withdrawn = instructor abandons a pending request; cancelled = instructor gives
// back approved leave; revoked = an admin takes approved leave away.
export const leaveStatusEnum = pgEnum('leave_status', [
  'pending',
  'approved',
  'rejected',
  'withdrawn',
  'cancelled',
  'revoked',
])
// 'none' = a full day. morning/afternoon are accepted by the schema but refused
// at submission until half days land.
export const leaveHalfDayEnum = pgEnum('leave_half_day', ['none', 'morning', 'afternoon'])

// Staff Updates: the kinds of event a staff member is told about. A new
// kind adds a value here and a composer in services/attention/updates.ts.
export const staffUpdateKindEnum = pgEnum('staff_update_kind', [
  'leave_decided',
  'session_assigned',
  'class_cancelled_by_instructor',
  'pt_session_cancelled_by_instructor',
  'staff_joined',
  'permissions_changed',
  'session_changed',
  'session_cancelled_by_admin',
  'pt_session_cancelled_by_member',
])

// Ledger
export const auditActorTypeEnum = pgEnum('audit_actor_type', ['staff', 'system'])
export const stripePaymentKindEnum = pgEnum('stripe_payment_kind', ['workshop', 'class_package', 'pt_package', 'corporate_package', 'merch'])
export const stripePaymentStatusEnum = pgEnum('stripe_payment_status', ['pending', 'succeeded', 'refunded', 'failed'])

/**
 * What a Purchase bought. A separate axis from `stripe_payment_kind`, which
 * says what a *payment* was for: a standalone Cross-Location Add-On is its own
 * kind of sale but has always been recorded in the ledger as a `class_package`,
 * because Add-On revenue is read off the plan's own column rather than off the
 * payment row (§15). The Purchase is the thing that was bought, so it says so.
 * `corporate_package` exists here only because historical payments carry it.
 */
export const purchaseKindEnum = pgEnum('purchase_kind', [
  'class_package',
  'pt_package',
  'workshop',
  'merch',
  'cross_location_add_on',
  'corporate_package',
])

/**
 * Where a Purchase's money has got to.
 *
 * `open` — a Balance is outstanding, and nothing has been granted.
 * `paid` — settled. Everything bought has been delivered.
 * `refunded` — settled and then unwound in full. There is still no partial refund (§14).
 * `abandoned` — the member never finished, and what they paid is owed back.
 */
export const purchaseStatusEnum = pgEnum('purchase_status', [
  'open',
  'paid',
  'refunded',
  'abandoned',
])

/**
 * How money that never reached a payment provider was paid — a sale made
 * before the studio came to the platform, migrated. A payment the provider took
 * records the provider's own method name on its payment row instead, as text,
 * because the provider's list grows without us.
 */
export const offlinePaymentMethodEnum = pgEnum('offline_payment_method', [
  'cash',
  'card',
  'paynow',
  'bank_transfer',
  'other',
])

/**
 * Who **Sold** a sale: the customer it was sold to, or a staff member, whom
 * the row beside it names (be/CONTEXT.md § Money). Null is nobody said.
 */
export const saleProcessorEnum = pgEnum('sale_processor', ['customer', 'staff'])

/**
 * Who took a payment. `stripe` is the studio's own Stripe account. `paynow` is
 * the studio itself: the member paid its PayNow QR, and staff confirmed the
 * money arrived. `manual` is the studio too: staff took the money themselves (the
 * studio's own card machine, a PayNow transfer they saw, cash) and added the package
 * from the member's page, saying how it was paid (`services/packages/staff-sale.ts`).
 * No provider holds a `paynow` or `manual` payment, so nothing may ask one
 * about it, a Refund included.
 */
export const paymentProviderEnum = pgEnum('payment_provider', ['stripe', 'paynow', 'manual'])

/**
 * Where a PayNow Payment has got to.
 *
 * `awaiting` — the member was shown the QR and has not said they paid.
 * `submitted` — the member says they paid. Pending confirmation by staff.
 * `confirmed` — staff saw the money: recorded, and what was bought is granted.
 * `rejected` — staff found no such payment. Nothing was granted.
 * `cancelled` — taken back by the member after they said they paid, or replaced
 * by a later checkout before they did (`submitted_at` is null).
 */
export const paynowPaymentStatusEnum = pgEnum('paynow_payment_status', [
  'awaiting',
  'submitted',
  'confirmed',
  'rejected',
  'cancelled',
])

// Content
export const emailRecipientKindEnum = pgEnum('email_recipient_kind', ['client', 'staff'])
// Spec §4j uses `email_log` with a `status` column. The pgEnum is named `email_log_status` per
// backend-architecture.md §4 enum list; the existing migration named the pg enum `email_status`
// — we rename here to track the spec. The column reference is updated in `content.ts`.
// The last four are what Resend's webhook reports after a send; see
// services/notifications/delivery-outcomes.ts for the order they move in.
// `skipped` is an email the studio switched off: logged, never handed to the
// mailer (services/notifications/switches.ts).
export const emailLogStatusEnum = pgEnum('email_log_status', [
  'queued',
  'sent',
  'failed',
  'delivered',
  'bounced',
  'complained',
  'delivery_delayed',
  'suppressed',
  'skipped',
])

// ClassPass import. What a forwarded email turned out to be, and what
// became of it. `gmail_confirmation` is Gmail's own email asking the studio to
// confirm the forwarding address; `other` is anything that is neither.
// Outcomes: `imported` booked the member; `waitlisted` found the class full and
// put them in its line as a ClassPass waiting entry; `cancelled` cancelled the
// booking (or withdrew the waiting entry, or closed the open review item) a
// cancellation names; `noop` changed nothing, a booking closed in review because
// ClassPass had cancelled it included; `review` / `unparsed` are kept for ClassPass review.
export const classpassEmailKindEnum = pgEnum('classpass_email_kind', [
  'booking',
  'cancellation',
  'roster',
  'marketing',
  'gmail_confirmation',
  'other',
])
export const classpassEmailOutcomeEnum = pgEnum('classpass_email_outcome', [
  'imported',
  'cancelled',
  'noop',
  'ignored',
  'refused',
  'unparsed',
  'review',
  'waitlisted',
])

// Why a ClassPass email was not placed: kept with an outcome of
// `review` (or `unparsed`) so ClassPass review can list and filter it.
// `unparsed`: a required field could not be read. `unmapped_location`: no
// ClassPass location mapping for the email's location. `no_class` /
// `ambiguous_class` / `class_cancelled`: the class at that Location and time.
// `client_deleted`: the member's record here was removed. `already_booked`:
// the member already holds a seat on that class. `import_off`: a trusted
// booking or cancellation that arrived while the import was switched off, kept
// for an Admin to decide on. `import_error`: placing it failed unexpectedly;
// the email is kept and the error logged.
export const classpassReviewReasonEnum = pgEnum('classpass_review_reason', [
  'unparsed',
  'unmapped_location',
  'no_class',
  'ambiguous_class',
  'class_cancelled',
  'client_deleted',
  'already_booked',
  'import_off',
  'import_error',
])

// TS type aliases (handy for service layer)
export type TenantStatus = (typeof tenantStatusEnum.enumValues)[number]
export type StaffRole = (typeof staffRoleEnum.enumValues)[number]
export type StaffStatus = (typeof staffStatusEnum.enumValues)[number]
export type ClientPackageKind = (typeof clientPackageKindEnum.enumValues)[number]
export type ClassPackageKind = (typeof classPackageKindEnum.enumValues)[number]
export type PromotionParent = (typeof promotionParentEnum.enumValues)[number]
export type PromotionKind = (typeof promotionKindEnum.enumValues)[number]
export type PromoCodeKind = (typeof promoCodeKindEnum.enumValues)[number]
export type PromoCodeStatus = (typeof promoCodeStatusEnum.enumValues)[number]
export type PromoCodeProduct = (typeof promoCodeProductEnum.enumValues)[number]
export type PromoCodeRedemptionStatus = (typeof promoCodeRedemptionStatusEnum.enumValues)[number]
export type PtRequestStatus = (typeof ptRequestStatusEnum.enumValues)[number]
export type PtRequestOrigin = (typeof ptRequestOriginEnum.enumValues)[number]
export type CorporateRequestStatus = (typeof corporateRequestStatusEnum.enumValues)[number]
export type BookingKind = (typeof bookingKindEnum.enumValues)[number]
export type BookingState = (typeof bookingStateEnum.enumValues)[number]
export type BookingSeat = (typeof bookingSeatEnum.enumValues)[number]
export type WaitlistStatus = (typeof waitlistStatusEnum.enumValues)[number]
export type Lifecycle = (typeof lifecycleEnum.enumValues)[number]
export type LeaveType = (typeof leaveTypeEnum.enumValues)[number]
export type LeaveStatus = (typeof leaveStatusEnum.enumValues)[number]
export type LeaveHalfDay = (typeof leaveHalfDayEnum.enumValues)[number]
export type ClassDifficulty = (typeof classDifficultyEnum.enumValues)[number]
export type ClassPassEmailKind = (typeof classpassEmailKindEnum.enumValues)[number]
export type ClassPassEmailOutcome = (typeof classpassEmailOutcomeEnum.enumValues)[number]
export type ClassPassReviewReason = (typeof classpassReviewReasonEnum.enumValues)[number]
