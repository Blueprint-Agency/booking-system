import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { tenantId } from '../../../middleware/tenant'
import {
  listClientsPage,
  createClient,
  getClientContact,
  listRecentAdjustments,
  softDeleteClient,
  restoreClient,
  type ClientRow,
  type ClientListRow,
  type ManualAdjustmentRow,
} from '../../../services/clients/manage'
import {
  listClientPackages,
  splitWallet,
  type ClientPackageWithSource,
} from '../../../services/packages/entitlements'
import {
  listCancelledMemberBookings,
  listMemberBookings,
  memberAttendanceSummary,
  type MemberBookingRow,
  type MemberCancelledRow,
} from '../../../services/bookings/member-history'
import { staffCancelPreviewJson } from '../../../services/bookings/staff-cancel-preview'
import { staffCancellationJson } from '../../../services/bookings/cancellation-summary'
import {
  processedByView,
  saleProcessors,
  saleRef,
  type ProcessedByView,
  type SaleRef,
} from '../../../services/billing/sale-processor'
import { processedByField } from './processed-by'
import { issuedRefundView } from './refund-view'
import { paynowPaymentView } from './paynow-view'
import { listPendingPaynowPayments } from '../../../services/paynow/payments'
import { listMemberPayments, type MemberPaymentView } from '../../../services/billing/member-payments'
import {
  ADD_ON_METHODS,
  adjustBalance,
  MAX_PACKAGE_BALANCE,
  setBalance,
  setCrossLocationAddOn,
  setBoundInstructor,
  setHomeLocation,
  setPackageExpiry,
  type ClientPackageRow,
} from '../../../services/packages/adjust'
import {
  issueRefund,
  issueSaleRefund,
  issueWorkshopRefund,
  listWorkshopPurchases,
  refundStatesFor,
  type RefundState,
  type WorkshopPurchase,
} from '../../../services/billing/refunds'
import { removeComplimentaryPackage } from '../../../services/packages/complimentary'
import { STAFF_SALE_METHODS } from '../../../services/billing/staff-sale'
import { addPackageByStaff } from '../../../services/packages/staff-sale'
import { sellWorkshopPlaceByStaff } from '../../../services/workshops/staff-sale'
import { sellMerchByStaff } from '../../../services/catalog/merch-staff-sale'
import { creditHistory, serializeCreditHistory } from '../../../services/packages/credit-history'
import { changeClientEmail } from '../../../services/clients/change-email'
import { editClientProfile } from '../../../services/clients/edit-profile'
import {
  banFromBooking,
  BOOKING_BAN_MAX_DAYS,
  liftBookingBan,
  liveBookingBan,
} from '../../../services/clients/booking-ban'
import { now } from '../../../lib/clock'
import { explainInvalid } from '../../explain-invalid'
import { dateTime } from '../../../shared/date-time'
import { editedPriceField } from '../../../shared/sale-price'
import { clientGenderEnum } from '../../../db/enums'
import {
  listMemberSessions,
  sendMemberSetPasswordLink,
  signMemberOutEverywhere,
} from '../../../services/auth/account-access'
import { exportMember } from '../../../services/clients/member-export'
import { deleteMemberPermanently } from '../../../services/clients/member-delete'
import { memberArchiveFilename, packArchive } from '../../../services/tenants/transfer-archive'
import { sessionView } from '../session-view'
import { publicObjectUrl } from '../../../lib/r2'
import {
  listOpenPurchases,
  type OpenPurchaseView,
} from '../../../services/billing/open-purchases'

const idParam = z.object({ id: z.string().uuid() })
const idPkgParam = z.object({ id: z.string().uuid(), pid: z.string().uuid() })
const idBookingParam = z.object({ id: z.string().uuid(), bid: z.string().uuid() })

// Paged since the first studio arrived with thousands of imported members: the
// list is one page at a time, and search, filter and sort run on the server so
// they apply to every member rather than to the page on screen.
const CLIENTS_PAGE_SIZE_DEFAULT = 50
const CLIENTS_PAGE_SIZE_MAX = 200
const listQuery = z.object({
  q: z.string().max(200).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  // Stringly-typed because Hono query params are strings; only "true" enables.
  include_deleted: z.enum(['true', 'false']).optional(),
  // The Customers page's pills. Absent is "all".
  filter: z.enum(['active', 'trials', 'blocked', 'no_email', 'bouncing']).optional(),
  sort: z.enum(['joined', 'name']).optional(),
  // An Entity id: the Trials filter and its funnel read for that Entity. Ignored
  // under any other filter.
  entity: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  page_size: z.coerce
    .number()
    .int()
    .min(1)
    .max(CLIENTS_PAGE_SIZE_MAX)
    .default(CLIENTS_PAGE_SIZE_DEFAULT),
})

const EMAIL_MESSAGE = 'Enter a full email address, like name@example.com.'

const createSchema = z.object({
  name: z.string({ message: 'A name must be text.' }).min(1, 'A name is required.').max(160, 'A name can be at most 160 characters.'),
  email: z.string({ message: EMAIL_MESSAGE }).email(EMAIL_MESSAGE),
  phone: z.string({ message: 'A phone number must be text.' }),
  gender: z
    .enum(clientGenderEnum.enumValues, {
      message: 'Gender is female, male, non-binary or prefer not to say.',
    })
    .optional(),
  // Off when the studio tells the member itself: the account is made all the
  // same, and their first sign-in mails them the set-password link.
  send_invite: z.boolean().default(true),
})

// No edit can move a balance further than the most it may hold, either way.
const adjustSchema = z.object({
  delta: z.number().int().min(-MAX_PACKAGE_BALANCE).max(MAX_PACKAGE_BALANCE),
  reason: z.string().min(1).max(2000),
})
const balanceSchema = z.object({
  balance: z.number().int().min(0).max(MAX_PACKAGE_BALANCE),
  reason: z.string().min(1).max(2000),
})
// Attach at an amount, or remove with null. Zero is a legitimate amount — a
// comped Add-On is recorded as $0, never as absent.
const crossLocationSchema = z.object({
  paid_sgd: z.number().min(0).max(99999).nullable(),
  // How a new sale was paid. The portal requires it above S$0; left out by one
  // from before it asked, and then recorded as not known.
  method: z.enum(ADD_ON_METHODS).nullish(),
  // Who processed it: a new sale above S$0 is refused without it.
  processed_by: processedByField,
  reason: z.string().min(1).max(2000),
})
// A Refund is always the full amount, so there is deliberately no amount field.
// The reason is mandatory — it is the only record of why an admin refunded, and
// the only one that survives a purchase that was not Untouched.
const refundSchema = z.object({
  reason: z.string().min(1).max(2000),
})
// Removing a **Complimentary Package** takes a reason and nothing else,
// like a Refund does — but it is not one, and CONTEXT.md keeps the two words
// apart, so it gets its own name rather than borrowing that one.
const removeSchema = z.object({
  reason: z.string().min(1).max(2000),
})
// Moving a member's Home Location (§7). The reason is mandatory and there is no
// "clear it" — an Unlimited Plan always Covers exactly one Location.
const homeLocationSchema = z.object({
  location_id: z.string().uuid(),
  reason: z.string().min(1).max(2000),
})
// Binding a purchased PT Package to an instructor, moving it, or clearing it
// back to open. Null is a real value here and not an omission — it is
// how an admin reopens a package to the whole roster — so the field is required
// and nullable rather than optional.
const boundInstructorSchema = z.object({
  instructor_id: z.string().uuid().nullable(),
  reason: z.string().min(1).max(2000),
})
// Adding a package as a **Staff Sale**. Home Location, the Add-On and the Bound
// Instructor are the same three choices a checkout makes, and the service
// refuses the combinations that make no sense, as it does a gift with a price or
// a price with no note, so nothing is conditioned here.
const staffSaleFields = {
  /** Made by the form when it opens: sent twice, it is one sale. */
  request_id: z.string().uuid(),
  // Any whole number of cents: no card is charged here, so Stripe's least does not apply.
  price_sgd: editedPriceField,
  /** The total the form showed, Add-On included: refused when the sale no longer comes to it. */
  total_sgd: editedPriceField,
  payment_method: z.enum(STAFF_SALE_METHODS, { message: 'Choose how it was paid: card, PayNow, cash, bank transfer or gift.' }),
  note: z.string({ message: 'A note must be text.' }).max(2000, 'A note can be at most 2000 characters.').nullish(),
  processed_by: processedByField,
}
const addPackageSchema = z.object({
  ...staffSaleFields,
  package_kind: z.enum(['class', 'pt']),
  package_id: z.string().uuid(),
  location_id: z.string().uuid().nullish(),
  /** Sell the Cross-Location Add-On with an Unlimited Plan, at the studio's rate on top; free with a gift. */
  cross_location: z.boolean().optional(),
  instructor_id: z.string().uuid().nullish(),
})
// Selling one Merch item, the same way.
const sellMerchSchema = z.object({
  ...staffSaleFields,
  merch_id: z.string().uuid(),
})
// Selling a workshop place, the same way. `allow_clash` is staff's "Add anyway"
// after a `time_clash` refusal showed them what the member already holds.
const sellWorkshopSchema = z.object({
  ...staffSaleFields,
  workshop_id: z.string().uuid(),
  workshop_tier_id: z.string().uuid(),
  allow_clash: z.boolean().optional(),
})
// Changing a member's email. Trimming and lower-casing are the service's, so
// one rule covers this route and every other path onto the column.
const emailSchema = z.object({
  email: z.string({ message: EMAIL_MESSAGE }).email(EMAIL_MESSAGE).max(254, 'An email address can be at most 254 characters.'),
})
// Editing a member's profile: any of the three, gender nullable to clear
// it. The trimmed 1–160 / 1–40 limits are the service's, so they answer with
// the same sentence however the profile is edited.
const profileSchema = z
  .object({
    name: z.string({ message: 'A name must be text.' }).optional(),
    phone: z.string({ message: 'A phone number must be text.' }).optional(),
    gender: z
      .enum(clientGenderEnum.enumValues, {
        message: 'Gender is female, male, non-binary, prefer not to say, or none.',
      })
      .nullable()
      .optional(),
  })
  .refine(b => b.name !== undefined || b.phone !== undefined || b.gender !== undefined, {
    message: 'Change at least one of name, gender and phone.',
  })
const BAN_DAYS_MESSAGE = `Choose a whole number of days, from 1 to ${BOOKING_BAN_MAX_DAYS}.`
const bookingBanSchema = z.object({
  days: z
    .number({ message: BAN_DAYS_MESSAGE })
    .int(BAN_DAYS_MESSAGE)
    .min(1, BAN_DAYS_MESSAGE)
    .max(BOOKING_BAN_MAX_DAYS, BAN_DAYS_MESSAGE),
  reason: z.string({ message: 'A reason must be text.' }).max(2000, 'A reason can be at most 2000 characters.').optional(),
})
const EXPIRY_MESSAGE = 'A new expiry must be a date, like 2026-01-31, or none.'
const expirySchema = z.object({
  expires_at: dateTime('A new expiry', EXPIRY_MESSAGE).nullable(),
  reason: z
    .string({ message: 'A reason must be text.' })
    .min(1, 'Give a reason for the change.')
    .max(2000, 'A reason can be at most 2000 characters.'),
})

// The directory row carries the trial funnel with it (started / attended /
// converted) so the Customers page answers "how did trials do" from the list it
// already loads, rather than from a second read.
function clientListRow(c: ClientListRow) {
  return {
    ...clientRow(c),
    trial_started_at: c.trialStartedAt,
    attended: c.attended,
    converted: c.converted,
    // Why mail isn't reaching them, and since when. Null under any other filter.
    email_problem: c.emailProblem && { status: c.emailProblem.status, at: c.emailProblem.at },
  }
}

function clientRow(c: ClientRow) {
  const bannedUntil = liveBookingBan(c, now())
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    phone: c.phone,
    gender: c.gender,
    photo_url: publicObjectUrl(c.photoR2Key),
    status: c.status,
    joined_at: c.joinedAt,
    suspended_at: c.suspendedAt,
    deleted_at: c.deletedAt,
    deleted_by_staff_id: c.deletedByStaffId,
    // A Booking ban while it runs; one that has ended reads as none.
    booking_ban: bannedUntil && { until: bannedUntil, reason: c.bookingBanReason },
  }
}

function packageView(p: ClientPackageWithSource, refund: RefundState | undefined, processedBy: ProcessedByView) {
  return {
    // Who processed the sale, and the row Finance's own edit of it changes.
    processed_by: processedBy,
    // The Refund button and the notice above it (§14). `refund_notice` is null
    // when the purchase is **Untouched**; the portal renders the sentence and
    // works nothing out for itself.
    refundable: refund?.refundable ?? false,
    refund_notice: refund?.notice ?? null,
    // Classes and sessions it paid for that were attended or a no-show: the
    // very count `refund_notice` is worded from, sent for every package.
    used_count: refund?.attendedCount ?? 0,
    // The Purchase the bell's refund items link to (`?purchase=`).
    purchase_id: refund?.purchaseId ?? null,
    // How many returns the Refund will put on the statement.
    refund_payment_count: refund?.paymentCount ?? 0,
    // What the Refund dialog states before the admin commits: whether one
    // is already on its way, the amount going back, and what else it undoes.
    refund_progress: refund?.progress ?? 'none',
    refund_amount_sgd: refund?.amountSgd ?? '0.00',
    refund_includes_add_on: refund?.addOnIncluded ?? null,
    refund_upcoming_booking_count: refund?.upcomingBookingCount ?? 0,
    refund_promo_code: refund?.promoCode ?? null,
    // The studio took the money itself, here or before it came to the platform:
    // the admin sends it back, and this only records it.
    refund_by_hand: refund?.byHand ?? false,
    // Paid for before the studio came to the platform.
    paid_elsewhere: refund?.paidElsewhere ?? false,
    // The member's bank is disputing its payment: it pays for nothing new meanwhile.
    payment_disputed: p.paymentDisputed,
    id: p.id,
    kind: p.kind,
    is_trial: p.isTrial,
    source_package_id: p.sourcePackageId,
    package_name: p.packageName,
    credits_or_sessions_remaining: p.creditsOrSessionsRemaining,
    credits_or_sessions_total: p.creditsOrSessionsTotal,
    expires_at: p.expiresAt,
    purchased_at: p.purchasedAt,
    amount_paid_sgd: p.amountPaidSgd,
    // Frozen List Price (§15). The discount is derived on the client as list
    // minus paid — deliberately not stored and not sent as a third number.
    list_price_sgd: p.listPriceSgd,
    dormant: p.dormant,
    unlimited_location: p.location,
    duration_months: p.durationMonths,
    validity_days: p.validityDays,
    // The Cross-Location Add-On and what was paid for it (§5, §15) — null means
    // this plan Covers its Home Location only.
    cross_location_paid_sgd: p.crossLocationPaidSgd,
    // Given by an admin at no charge — what the portal offers "Remove"
    // on, and why the row shows S$0 against a real List Price without that
    // reading as a discount somebody granted at checkout.
    complimentary: p.complimentary,
    // Which Promo Code the member typed, frozen at purchase (§11). The text is
    // read through the id, so a later relabelling of the code cannot restate it.
    promo_code: p.promoCode,
    // The one instructor a PT Package's sessions go to; null means open to
    // anyone. Named even when they have since been archived — a package bound
    // to a leaver stays bound and must show as such until an admin rebinds it.
    bound_instructor: p.boundInstructor,
    // running | dormant | expired | used_up | ended — backend-derived, so the
    // portal never re-tests dates and balances to decide which list a row is in.
    standing: p.standing,
    // False on a comp, a $0 trial and a package imported from another system:
    // no online payment stands behind it, so there is no discount to derive.
    paid_online: p.paidOnline,
    voided: p.voided,
  }
}

function memberBookingView(b: MemberBookingRow | MemberCancelledRow) {
  return {
    booking_id: b.bookingId,
    kind: b.kind,
    title: b.title,
    tier_name: b.tierName,
    session_type: b.sessionType,
    starts_at: b.startsAt,
    ends_at: b.endsAt,
    location: b.location,
    instructor: b.instructor,
    state: b.state,
    check_in_state: b.checkInState,
    refund_outcome: b.refundOutcome,
    credits_used: b.creditsUsed,
    package_name: b.packageName,
    code: b.code,
    // `classpass` on a ClassPass booking, which the profile badges.
    source: b.source,
    booked_at: b.bookedAt,
    cancelled_at: b.cancelledAt,
    // Null when the portal offers no "Cancel booking" on it; otherwise what the
    // cancel dialog asks the Return / Keep credit choice from.
    cancel_preview: staffCancelPreviewJson(b.cancelPreview),
  }
}

/**
 * A cancelled booking — or a private-session request withdrawn or expired
 * while pending (`booking_id` null, `pt_request_id` set) — with who cancelled,
 * when, and where the credit went.
 */
function cancelledBookingView(b: MemberCancelledRow) {
  return {
    ...memberBookingView(b),
    pt_request_id: b.ptRequestId,
    ...staffCancellationJson(b.cancellation),
  }
}

function paymentView(p: MemberPaymentView, processedBy: ProcessedByView | null) {
  return {
    // Null while nothing is sold yet: a part payment of an open sale, or one given back before it settled.
    processed_by: processedBy,
    id: p.id,
    item_name: p.itemName,
    kind: p.kind,
    amount_sgd: p.amountSgd,
    status: p.status,
    purchase_status: p.purchaseStatus,
    // The studio's Receipt for the sale; null while it is part-paid.
    receipt_id: p.receiptId,
    // The provider's receipt for this charge, kept for now.
    receipt_url: p.receiptUrl,
    refunded_at: p.refundedAt,
    refund_processing: p.refundProcessing,
    part_refunded_sgd: p.partRefundedSgd,
    // `open` while the member's bank decides, `lost` once it took the money.
    dispute: p.dispute,
    // Merch given free: nothing was paid, and the Refund button takes it back.
    gift: p.gift,
    // Taken free by the member themselves: nothing to refund or take back.
    free: p.free,
    // The Refund button for what has no package or booking to hang one on.
    sale_refund: p.saleRefund && {
      purchase_id: p.saleRefund.purchaseId,
      purchase_kind: p.saleRefund.purchaseKind,
      amount_sgd: p.saleRefund.amountSgd,
      payment_count: p.saleRefund.paymentCount,
      by_hand: p.saleRefund.byHand,
    },
    created_at: p.createdAt,
  }
}
// A workshop purchase's row on the client detail page, beside the package rows
// (§14). The booking IS the purchase, so there is no source-package
// id or expiry to show — only what the Refund button and its notice need.
function workshopPurchaseView(w: WorkshopPurchase, processedBy: ProcessedByView) {
  return {
    processed_by: processedBy,
    booking_id: w.bookingId,
    purchase_id: w.purchaseId,
    workshop_name: w.workshopName,
    tier_name: w.tierName,
    amount_paid_sgd: w.amountPaidSgd,
    list_price_sgd: w.listPriceSgd,
    purchased_at: w.purchasedAt,
    cancelled: w.cancelled,
    refunded: w.refunded,
    place_kept: w.placeKept,
    refundable: w.refundable,
    refund_notice: w.refundNotice,
    refund_payment_count: w.paymentCount,
    refund_progress: w.progress,
    refund_amount_sgd: w.refundAmountSgd,
    refund_promo_code: w.promoCode,
    refund_by_hand: w.byHand,
    // Paid for before the studio came to the platform: a Refund only records it.
    paid_elsewhere: w.paidElsewhere,
    // Given free by the studio: the Refund button takes it back.
    gift: w.gift,
  }
}

/**
 * An unfinished Purchase on the client detail page.
 *
 * Deliberately its **own** list, beside the plans the member holds and never
 * mixed in with them: this is money the studio is holding against nothing
 * granted, and a row that sat among the packages would read as a package. The
 * member has no entitlement from it, cannot book on it, and must not be checked
 * in against it — which is what `grants_nothing` says in one word to every
 * surface that shows it.
 *
 * It **is** refundable from here, through
 * `POST /portal/admin/purchases/:id/refund` rather than through this file: the
 * Refund is aimed at the Purchase itself, since there is no plan and no booking
 * to aim it at. `refund_payment_count` is what the dialog needs — how many
 * returns one press of the button will put on the statement.
 */
function openPurchaseView(p: OpenPurchaseView) {
  return {
    id: p.id,
    kind: p.kind,
    item_name: p.itemName,
    total_sgd: p.totalSgd,
    paid_sgd: p.paidSgd,
    outstanding_sgd: p.outstandingSgd,
    part_paid_at: p.partPaidAt,
    created_at: p.createdAt,
    grants_nothing: true,
    refund_payment_count: p.paymentCount,
    refund_amount_sgd: p.refundSgd,
    refund_progress: p.refundProgress,
  }
}

function adjustmentView(a: ManualAdjustmentRow) {
  return {
    id: a.id,
    client_package_id: a.clientPackageId,
    delta: a.delta,
    reason: a.reason,
    acted_by_staff_id: a.actedByStaffId,
    created_at: a.createdAt,
  }
}

// A package edit returns the raw client_packages row — reshape to the same
// snake_case view the profile uses (total/name aren't on the row, so omit them;
// the client refetches the profile to repaint authoritative values).
function editedPackageView(p: ClientPackageRow) {
  return {
    id: p.id,
    kind: p.kind,
    credits_or_sessions_remaining: p.creditsOrSessionsRemaining,
    expires_at: p.expiresAt,
    cross_location_paid_sgd: p.crossLocationPaidSgd,
    // Just the id — the name lives on the profile row this edit tells the
    // client to refetch, and a name looked up twice is a name free to disagree.
    bound_instructor_id: p.boundInstructorId,
  }
}

const app = new Hono()
  .get('/', zValidator('query', listQuery), async c => {
    const q = c.req.valid('query')
    const includeDeleted = q.include_deleted === 'true'
    const result = await listClientsPage(tenantId(c), {
      q: q.q,
      status: q.status,
      includeDeleted,
      filter: q.filter,
      sort: q.sort,
      entity: q.entity,
      page: q.page,
      pageSize: q.page_size,
    })
    return c.json({
      clients: result.rows.map(clientListRow),
      total: result.total,
      page: q.page,
      page_size: q.page_size,
      // The Trial Funnel over every member the Trials filter matches, not just
      // this page. Null under any other filter.
      funnel: result.funnel,
    })
  })
  .post('/', zValidator('json', createSchema, explainInvalid('That customer is not valid.')), async c => {
    const body = c.req.valid('json')
    const staffId = c.get('staffUserId')
    const row = await createClient({
      tenantId: tenantId(c),
      name: body.name,
      email: body.email,
      phone: body.phone,
      gender: body.gender,
      sendInvite: body.send_invite,
      invitedByStaffId: staffId,
    })
    c.set('auditTarget', { table: 'clients', id: row.id })
    return c.json(clientRow(row), 201)
  })
  .get('/:id', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const tid = tenantId(c)
    // The member first, alone: a member of another studio is a 404 before
    // anything else about them is read.
    const contact = await getClientContact(tid, id)
    const [
      wallet,
      adjustments,
      refunds,
      workshopPurchases,
      openPurchases,
      upcoming,
      past,
      cancelled,
      attendance,
      payments,
      paynowPending,
    ] = await Promise.all([
      listClientPackages(tid, id, false),
      listRecentAdjustments(tid, id),
      refundStatesFor(tid, id),
      listWorkshopPurchases(tid, id),
      listOpenPurchases(tid, id),
      listMemberBookings(tid, id, 'upcoming'),
      listMemberBookings(tid, id, 'past'),
      listCancelledMemberBookings(tid, id),
      memberAttendanceSummary(tid, id),
      listMemberPayments(tid, id),
      listPendingPaynowPayments(tid, { clientId: id }),
    ])
    const { current, past: pastPackages } = splitWallet(wallet)
    const packageSale = (p: ClientPackageWithSource) =>
      saleRef(refunds[p.id]?.purchaseId ?? null, { of: 'package', id: p.id })
    const workshopSale = (w: WorkshopPurchase) => saleRef(w.purchaseId, { of: 'booking', id: w.bookingId })
    const processorOf = await saleProcessors(tid, [
      ...wallet.map(packageSale),
      ...workshopPurchases.map(workshopSale),
      ...payments.flatMap(p => p.sale ?? []),
    ])
    const processedBy = (sale: SaleRef) => processedByView(sale, processorOf(sale), contact.client.name)
    const packageRow = (p: ClientPackageWithSource) => packageView(p, refunds[p.id], processedBy(packageSale(p)))
    return c.json({
      ...clientRow(contact.client),
      dob: contact.client.dob,
      referred_by: contact.referredBy,
      // What the member can still use: running, or waiting for a first booking.
      packages: current.map(packageRow),
      // Expired, used up, refunded — newest first. Same shape, so the page
      // renders one card for both.
      past_packages: pastPackages.map(packageRow),
      upcoming_bookings: upcoming.map(memberBookingView),
      // Held only (attended, no-show, never ticked), capped at the most recent
      // PAST_BOOKINGS_LIMIT; `attendance` counts all.
      past_bookings: past.map(memberBookingView),
      // Every kind, from the moment it is cancelled, newest cancellation first,
      // capped the same way.
      cancelled_bookings: cancelled.map(cancelledBookingView),
      attendance: {
        attended: attendance.attended,
        no_shows: attendance.noShows,
        late_cancels: attendance.lateCancels,
        first_attended_at: attendance.firstAttendedAt,
        last_attended_at: attendance.lastAttendedAt,
      },
      payments: payments.map(p => paymentView(p, p.sale && processedBy(p.sale))),
      adjustments: adjustments.map(adjustmentView),
      workshop_purchases: workshopPurchases.map(w => workshopPurchaseView(w, processedBy(workshopSale(w)))),
      // Money held against nothing granted. Separate from `packages` on
      // purpose — see `openPurchaseView`.
      open_purchases: openPurchases.map(openPurchaseView),
      // What the member says they paid by PayNow, waiting on staff. Nothing is
      // granted for it yet either.
      paynow_pending: paynowPending.map(paynowPaymentView),
    })
  })
  // One package's Credit history — the profile's per-package history.
  .get('/:id/packages/:pid/credit-history', zValidator('param', idPkgParam), async c => {
    const { id, pid } = c.req.valid('param')
    const history = await creditHistory(tenantId(c), id, pid)
    return c.json(serializeCreditHistory(history, 'staff'))
  })
  // ---- package wallet edits (admin) ----
  .post('/:id/packages/:pid/adjust', zValidator('param', idPkgParam), zValidator('json', adjustSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await adjustBalance({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      delta: body.delta,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json(editedPackageView(row))
  })
  .post('/:id/packages/:pid/balance', zValidator('param', idPkgParam), zValidator('json', balanceSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await setBalance({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      balance: body.balance,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json(editedPackageView(row))
  })
  .post('/:id/packages/:pid/expiry', zValidator('param', idPkgParam), zValidator('json', expirySchema, explainInvalid('That expiry change is not valid.')), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await setPackageExpiry({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      expiresAt: body.expires_at ? new Date(body.expires_at) : null,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json(editedPackageView(row))
  })
  // Bind, move or clear a purchased PT Package's Bound Instructor (§33-§37).
  // Future scheduling only — sessions already on the calendar never move.
  .post('/:id/packages/:pid/bound-instructor', zValidator('param', idPkgParam), zValidator('json', boundInstructorSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await setBoundInstructor({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      instructorId: body.instructor_id,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json(editedPackageView(row))
  })
  .post('/:id/packages/:pid/cross-location', zValidator('param', idPkgParam), zValidator('json', crossLocationSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await setCrossLocationAddOn({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      paidSgd: body.paid_sgd === null ? null : body.paid_sgd.toFixed(2),
      method: body.method,
      processedBy: body.processed_by,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json(editedPackageView(row))
  })
  // Moving a member's Home Location (§7) — the correction for a Location picked
  // wrong at checkout. The service moves the Activated plan and any Dormant
  // renewal together and leaves every booking standing.
  .post('/:id/packages/:pid/location', zValidator('param', idPkgParam), zValidator('json', homeLocationSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await setHomeLocation({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      locationId: body.location_id,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json(editedPackageView(row))
  })
  // A Refund (§14). The handler calls the payment provider and returns — the
  // `charge.refunded` webhook voids the purchase, cancels its future bookings
  // and hands the Promo Code back, so a refund issued from the provider's
  // dashboard produces the identical unwind.
  .post('/:id/packages/:pid/refund', zValidator('param', idPkgParam), zValidator('json', refundSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const result = await issueRefund({
      tenantId: tenantId(c),
      clientId: id,
      clientPackageId: pid,
      reason: body.reason,
      actorStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json({
      refunded: true,
      attended_count: result.attendedCount,
      override: result.override,
      ...issuedRefundView(result),
    })
  })
  // A Refund on a workshop purchase (§14) — the same operation as
  // above, aimed at the booking that IS the purchase. `unwindRefund` is already
  // workshop-aware, so this reuses it unchanged.
  .post(
    '/:id/workshop-bookings/:bid/refund',
    zValidator('param', idBookingParam),
    zValidator('json', refundSchema),
    async c => {
      const { id, bid } = c.req.valid('param')
      const body = c.req.valid('json')
      const result = await issueWorkshopRefund({
        tenantId: tenantId(c),
        clientId: id,
        bookingId: bid,
        reason: body.reason,
        actorStaffId: c.get('staffUserId'),
      })
      c.set('auditTarget', { table: 'bookings', id: bid })
      return c.json({
        refunded: true,
        attended_count: result.attendedCount,
        override: result.override,
        ...issuedRefundView(result),
      })
    },
  )
  // A Refund on what has neither: Merch, a corporate package, or a
  // Cross-Location Add-On bought on its own. Aimed at the Purchase.
  .post('/:id/purchases/:pid/refund', zValidator('param', idPkgParam), zValidator('json', refundSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const result = await issueSaleRefund({
      tenantId: tenantId(c),
      clientId: id,
      purchaseId: pid,
      reason: c.req.valid('json').reason,
      actorStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'purchases', id: pid })
    return c.json({ refunded: true, ...issuedRefundView(result) })
  })
  // A **Staff Sale**: a catalogue package an admin adds, at the price they type
  // and paid the way they say. A sale like any other, Receipt and email included.
  .post('/:id/packages', zValidator('param', idParam), zValidator('json', addPackageSchema, explainInvalid('That package could not be added.')), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const { clientPackageId } = await addPackageByStaff(tenantId(c), {
      requestId: body.request_id,
      clientId: id,
      packageKind: body.package_kind,
      packageId: body.package_id,
      priceSgd: body.price_sgd,
      totalSgd: body.total_sgd,
      method: body.payment_method,
      note: body.note ?? null,
      locationId: body.location_id ?? null,
      crossLocation: body.cross_location ?? false,
      instructorId: body.instructor_id ?? null,
      processedBy: body.processed_by,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: clientPackageId })
    return c.json({ client_package_id: clientPackageId }, 201)
  })
  // A **Staff Sale** of one Merch item.
  .post('/:id/merch-orders', zValidator('param', idParam), zValidator('json', sellMerchSchema, explainInvalid('That item could not be added.')), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const { orderId } = await sellMerchByStaff(tenantId(c), {
      requestId: body.request_id,
      clientId: id,
      merchId: body.merch_id,
      priceSgd: body.price_sgd,
      totalSgd: body.total_sgd,
      method: body.payment_method,
      note: body.note ?? null,
      processedBy: body.processed_by,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'merch_orders', id: orderId })
    return c.json({ order_id: orderId }, 201)
  })
  // A **Staff Sale** of a workshop place, booked at once.
  .post('/:id/workshop-bookings', zValidator('param', idParam), zValidator('json', sellWorkshopSchema, explainInvalid('That workshop could not be added.')), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const { bookingId } = await sellWorkshopPlaceByStaff(tenantId(c), {
      requestId: body.request_id,
      clientId: id,
      workshopId: body.workshop_id,
      workshopTierId: body.workshop_tier_id,
      priceSgd: body.price_sgd,
      totalSgd: body.total_sgd,
      method: body.payment_method,
      note: body.note ?? null,
      allowClash: body.allow_clash ?? false,
      processedBy: body.processed_by,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'bookings', id: bookingId })
    if (body.allow_clash) c.set('auditDetail', { allow_clash: true })
    return c.json({ booking_id: bookingId }, 201)
  })
  // Removing a Complimentary Package no sale stands behind (given before gifts
  // were sales, or imported), while it is Untouched. Not the Refund route: there
  // is no sale to refund. The row goes and its not-yet-held bookings are cancelled.
  .post('/:id/packages/:pid/remove', zValidator('param', idPkgParam), zValidator('json', removeSchema), async c => {
    const { id, pid } = c.req.valid('param')
    const body = c.req.valid('json')
    const result = await removeComplimentaryPackage(tenantId(c), {
      clientId: id,
      clientPackageId: pid,
      reason: body.reason,
      actedByStaffId: c.get('staffUserId'),
    })
    c.set('auditTarget', { table: 'client_packages', id: pid })
    return c.json({ removed: true, cancelled_bookings: result.cancelledBookings })
  })
  // The member's email — the address they sign in with and the one the
  // studio writes to, moved together.
  .post('/:id/email', zValidator('param', idParam), zValidator('json', emailSchema, explainInvalid(EMAIL_MESSAGE)), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await changeClientEmail({
      tenantId: tenantId(c),
      clientId: id,
      email: body.email,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    c.set('auditTarget', { table: 'clients', id })
    return c.json(clientRow(row))
  })
  // The member's name, gender and phone, in one save.
  .patch('/:id/profile', zValidator('param', idParam), zValidator('json', profileSchema, explainInvalid('That profile is not valid.')), async c => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const row = await editClientProfile({
      tenantId: tenantId(c),
      clientId: id,
      actorStaffId: c.get('staffUserId'),
      name: body.name,
      phone: body.phone,
      gender: body.gender,
    })
    c.set('auditTarget', { table: 'clients', id })
    return c.json(clientRow(row))
  })
  // ---- Booking ban: the member keeps their account and cannot book for
  // themselves until it ends. Banning again replaces what was left. The
  // service files the audit row, with the dates and the reason.
  .put('/:id/booking-ban', zValidator('param', idParam), zValidator('json', bookingBanSchema, explainInvalid(BAN_DAYS_MESSAGE)), async c => {
    const { id } = c.req.valid('param')
    const { days, reason } = c.req.valid('json')
    const row = await banFromBooking({ tenantId: tenantId(c), clientId: id, actorStaffId: c.get('staffUserId'), days, reason })
    c.set('auditFiled', true)
    return c.json(clientRow(row))
  })
  .delete('/:id/booking-ban', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const row = await liftBookingBan({ tenantId: tenantId(c), clientId: id, actorStaffId: c.get('staffUserId') })
    c.set('auditFiled', true)
    return c.json(clientRow(row))
  })
  // Blocking is DELETE /:id + POST /:id/restore below — there is deliberately no
  // separate suspend mechanism.
  // ---- soft delete + restore ----
  .delete('/:id', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const row = await softDeleteClient({
      tenantId: tenantId(c),
      targetClientId: id,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    c.set('auditTarget', { table: 'clients', id })
    return c.json(clientRow(row))
  })
  .post('/:id/restore', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const row = await restoreClient({
      tenantId: tenantId(c),
      targetClientId: id,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    c.set('auditTarget', { table: 'clients', id })
    return c.json(clientRow(row))
  })
  // ---- permanent delete: the member's rows go, the studio's accounts
  // stay without them. Admin only. Not audited by id: the
  // audit row names the route, and the staff act names nobody.
  .delete('/:id/permanently', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    await deleteMemberPermanently({
      tenantId: tenantId(c),
      clientId: id,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    c.set('auditPath', c.req.routePath)
    return c.json({ deleted: true })
  })
  // ---- sessions ----
  .get('/:id/sessions', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const sessions = await listMemberSessions(tenantId(c), id)
    return c.json({ sessions: sessions.map(sessionView) })
  })
  .post('/:id/sessions/revoke', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const revoked = await signMemberOutEverywhere({
      tenantId: tenantId(c),
      clientId: id,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    c.set('auditTarget', { table: 'clients', id })
    return c.json({ revoked })
  })
  // ---- set-password link ----
  .post('/:id/send-set-password', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    await sendMemberSetPasswordLink({
      tenantId: tenantId(c),
      clientId: id,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    c.set('auditTarget', { table: 'clients', id })
    return c.json({ sent: true })
  })
  // ---- member export: everything the studio holds about the member, as
  // a zip, for an access request. Admin only; logged as a staff act.
  .get('/:id/export', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    const archive = await exportMember({
      tenantId: tenantId(c),
      clientId: id,
      actorStaffId: c.get('staffUserId'),
      from: c.req.raw.headers,
    })
    const bytes = await packArchive(archive)
    const filename = memberArchiveFilename(archive.manifest.tenant.slug, id, archive.manifest.exportedAt)
    c.header('Content-Type', 'application/zip')
    c.header('Content-Disposition', `attachment; filename="${filename}"`)
    c.header('Access-Control-Expose-Headers', 'Content-Disposition')
    // Copies off Node's shared buffer pool, as the studio export does.
    return c.newResponse(new Uint8Array(bytes))
  })

export default app
