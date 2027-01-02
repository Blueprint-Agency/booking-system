import type { StaffCancellation } from "./cancellations";
import type { BookingSource } from "./class-seats";
import type { PaynowPayment } from "./paynow";
import type { ProcessedBy } from "./processed-by";
import { refundProgressStatus, type PaymentStanding, type RefundProgress, type SaleSold } from "./refund-copy";
import type { StaffCancelPreview } from "./staff-cancel";
import type { StatusKey } from "./status";

/** A customer's page, as `GET /portal/admin/clients/:id` sends it. */

export type PackageKind = "credit_bundle" | "unlimited" | "trial" | "pt";

export type PackageStanding = "running" | "dormant" | "expired" | "used_up" | "ended";

export interface ApiPackage {
  id: string;
  /** The Purchase that paid for it: what the bell's `?purchase=` names. */
  purchase_id: string | null;
  kind: PackageKind;
  /** Sold as a trial, whatever its kind. Optional: a server from before PT trials does not send it. */
  is_trial?: boolean;
  source_package_id: string | null;
  package_name: string;
  credits_or_sessions_remaining: number | null;
  credits_or_sessions_total: number | null;
  expires_at: string | null;
  purchased_at: string;
  amount_paid_sgd: string;
  /** Catalogue price frozen at purchase. The money off is derived from these two. */
  list_price_sgd: string;
  /** Backend-derived — never re-tested here as "unlimited and no end date". */
  dormant: boolean;
  unlimited_location: { id: string; name: string } | null;
  duration_months: number | null;
  /** What the member paid for the Cross-Location Add-On; null means Home Location only. */
  cross_location_paid_sgd: string | null;
  /** The Promo Code the member typed at purchase; null if none. */
  promo_code: string | null;
  /**
   * The one instructor this PT Package's sessions go to; null means open to
   * anyone. Still named after they are archived — the package stays bound until
   * an admin rebinds it.
   */
  bound_instructor: { id: string; name: string } | null;
  /** There is money to give back, or it is a gift that can be taken back (§14). */
  refundable: boolean;
  /**
   * A gift, or a free package from before gifts were sales. Why S$0 against a
   * real list price is not a discount on a sale.
   */
  complimentary: boolean;
  /**
   * Backend-composed — "3 classes used (attended or no-show) since 12 Jun 2026",
   * or null when the purchase is Untouched. A notice, never a gate: the refund
   * is still allowed.
   */
  refund_notice: string | null;
  /** Classes attended or a no-show, as the notice counts them. Optional: a server not yet redeployed does not send it. */
  used_count?: number;
  /** How many refunds the Refund will put on the statement. */
  refund_payment_count: number;
  /** Whether a Refund is already on its way — the action is withheld while one is. */
  refund_progress: RefundProgress;
  /** What the Refund gives back — the whole Purchase, Add-On included when bought with it. */
  refund_amount_sgd: string;
  /** Add-On bought with the plan (true), separately (false), or none (null). */
  refund_includes_add_on: boolean | null;
  /** Bookings still ahead on this package — the Refund cancels every one. */
  refund_upcoming_booking_count: number;
  /** The Promo Code the Refund frees, or null. */
  refund_promo_code: string | null;
  /** The studio took the money itself: the admin gives it back themselves. */
  refund_by_hand?: boolean;
  /** Paid for before the studio came to the platform. Optional, as the next: a server not yet redeployed sends neither. */
  paid_elsewhere?: boolean;
  /** The member's bank wants its payment back, so it pays for nothing new. */
  payment_disputed?: boolean;
  /** Backend-derived; decides which list the package is in and its status. */
  standing: PackageStanding;
  /**
   * An online payment stands behind it. False on a comp, a $0 trial and a
   * package imported from another system — none has a discount to derive.
   */
  paid_online: boolean;
  voided: boolean;
  /** Who processed the sale. Optional, here and below: a server not yet redeployed does not send it. */
  processed_by?: ProcessedBy | null;
}

/**
 * Running is the normal state of a current package, so it has none. A dormant
 * one says Not started where its end date would be.
 */
const STANDING_STATUS: Partial<Record<PackageStanding, StatusKey>> = {
  expired: "expired",
  used_up: "usedUp",
  ended: "ended",
};

/** Why a past package is past, or null for a current one. One taken back or removed gave no money back: it has ended. */
export function pastReason(p: Pick<ApiPackage, "standing" | "voided" | "complimentary">): StatusKey | null {
  if (p.standing === "ended" && p.voided && !p.complimentary) return "refunded";
  return STANDING_STATUS[p.standing] ?? null;
}

/**
 * What kind of sale it was, where its price alone would mislead: S$0.00 on a
 * gift is not a discount, and an offline one is what the old system recorded.
 */
export function packageKinds(
  p: Pick<ApiPackage, "kind" | "is_trial" | "complimentary" | "paid_online">,
): ("Trial" | "Gift" | "Offline")[] {
  return [
    ...(p.is_trial || p.kind === "trial" ? (["Trial"] as const) : []),
    ...(p.complimentary ? (["Gift"] as const) : p.paid_online ? [] : (["Offline"] as const)),
  ];
}

/** The same for a workshop place. */
export const workshopKind = (w: Pick<ApiWorkshopPurchase, "gift" | "paid_elsewhere">): "Gift" | "Offline" | null =>
  w.gift ? "Gift" : w.paid_elsewhere ? "Offline" : null;

/** What somebody has to do something about: the bank wants the money back, or a Refund is not finished. */
export function packageAlerts(p: Pick<ApiPackage, "refund_progress" | "payment_disputed">): StatusKey[] {
  const refund = refundProgressStatus(p.refund_progress);
  return [...(refund ? [refund] : []), ...(p.payment_disputed ? (["disputed"] as const) : [])];
}

export interface ApiBooking {
  booking_id: string;
  kind: "class" | "workshop" | "pt";
  /** Class type or workshop name; null for a private session. */
  title: string | null;
  tier_name: string | null;
  session_type: "1on1" | "2on1" | null;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  instructor: string | null;
  state: "confirmed" | "cancelled" | "no_show";
  check_in_state: "pending" | "attended" | "no_show" | "n_a";
  refund_outcome: "credit_returned" | "session_returned" | "stripe_refunded" | "forfeited" | "n_a";
  credits_used: number | null;
  package_name: string | null;
  code: string;
  /** `classpass` on a ClassPass booking, which ClassPass paid for. */
  source: BookingSource;
  booked_at: string;
  cancelled_at: string | null;
  /**
   * What the cancel dialog asks Return / Keep credit from. Null when the
   * booking cannot be cancelled from here.
   */
  cancel_preview: StaffCancelPreview | null;
}

/**
 * A cancelled booking with who cancelled and where the credit went. A
 * private-session request withdrawn or expired while pending never had a
 * booking: `booking_id` and `code` are null and `pt_request_id` names it.
 */
export interface ApiCancelledBooking
  extends Omit<ApiBooking, "booking_id" | "code" | "cancelled_at">,
    StaffCancellation {
  booking_id: string | null;
  pt_request_id: string | null;
  code: string | null;
}

interface ApiAttendance {
  attended: number;
  no_shows: number;
  late_cancels: number;
  first_attended_at: string | null;
  last_attended_at: string | null;
}

export interface ApiPayment extends PaymentStanding {
  id: string;
  item_name: string;
  kind: string;
  amount_sgd: string;
  purchase_status: "open" | "paid" | "refunded" | "abandoned";
  /** The studio's Receipt for the sale; null while it is part-paid. */
  receipt_id: string | null;
  /** The provider's own receipt for this charge: shown only where there is no Receipt. */
  receipt_url: string | null;
  refunded_at: string | null;
  /** Its Refund, where no package or booking on this page offers one. Optional: a server not yet redeployed does not send it. */
  sale_refund?: ApiSaleRefund | null;
  /** Null while nothing is sold yet. */
  processed_by?: ProcessedBy | null;
  created_at: string;
}

export interface ApiSaleRefund {
  purchase_id: string;
  purchase_kind: SaleSold;
  amount_sgd: string;
  payment_count: number;
  by_hand: boolean;
}

export interface ApiWorkshopPurchase {
  booking_id: string;
  /** The Purchase that paid for it: what the bell's `?purchase=` names. */
  purchase_id: string | null;
  workshop_name: string;
  tier_name: string | null;
  amount_paid_sgd: string;
  list_price_sgd: string;
  purchased_at: string;
  /** Its Workshop was cancelled and the money has not come back yet. */
  cancelled: boolean;
  /** Its money went back and the place still stands. Absent from a server not yet redeployed. */
  refunded?: boolean;
  /** Checked in or marked a no-show, so a Refund does not cancel the place. Absent from a server not yet redeployed. */
  place_kept?: boolean;
  refundable: boolean;
  refund_notice: string | null;
  refund_payment_count: number;
  refund_progress: RefundProgress;
  refund_amount_sgd: string;
  refund_promo_code: string | null;
  /** Paid to the studio itself (PayNow, its card machine, cash), or before it came to the platform: the admin sends the money back themselves. */
  refund_by_hand?: boolean;
  /** Paid for before the studio came to the platform; absent from a server not yet redeployed. */
  paid_elsewhere?: boolean;
  /** Given free by the studio: the Refund button takes it back. Absent from a server not yet redeployed. */
  gift?: boolean;
  processed_by?: ProcessedBy | null;
}

/** What has become of a workshop's money, the most pressing first. None of it, mostly. */
export function workshopStates(w: Pick<ApiWorkshopPurchase, "refund_progress" | "cancelled" | "refunded">): StatusKey[] {
  const refund = refundProgressStatus(w.refund_progress);
  return [
    ...(refund ? [refund] : []),
    ...(w.cancelled && w.refund_progress === "none" ? (["notRefunded"] as const) : []),
    ...(w.refunded ? (["refunded"] as const) : []),
  ];
}

/**
 * A purchase the member started paying for and has not finished.
 *
 * Money the studio is holding against **nothing granted**: no plan, no place,
 * no credits. It is listed apart from the packages for exactly that reason —
 * a row among them would read as an entitlement, and the front desk would let
 * somebody into a class they have not finished paying for.
 */
export interface ApiOpenPurchase {
  id: string;
  kind: string;
  item_name: string;
  total_sgd: string;
  paid_sgd: string;
  outstanding_sgd: string;
  part_paid_at: string | null;
  created_at: string;
  grants_nothing: boolean;
  /** How many returns one press of Refund will put on the statement. */
  refund_payment_count: number;
  /** What the Refund gives back. Optional: a server not yet redeployed does not send it. */
  refund_amount_sgd?: string;
  refund_progress: RefundProgress;
}

export interface ApiProfile {
  id: string;
  name: string;
  email: string;
  phone: string;
  photo_url: string | null;
  status: "active" | "suspended";
  joined_at: string;
  suspended_at: string | null;
  deleted_at: string | null;
  deleted_by_staff_id: string | null;
  /** While it runs. Optional: a backend not yet redeployed does not send it. */
  booking_ban?: { until: string; reason: string | null } | null;
  gender: "female" | "male" | "non_binary" | "prefer_not_to_say" | null;
  /** yyyy-mm-dd, or null when never given. */
  dob: string | null;
  referred_by: { id: string; name: string } | null;
  /** Current: running, or waiting for a first booking. */
  packages: ApiPackage[];
  /** Expired, used up, refunded — newest first. */
  past_packages: ApiPackage[];
  upcoming_bookings: ApiBooking[];
  /** Held only, the most recent 50; `attendance` counts every booking ever. */
  past_bookings: ApiBooking[];
  /** Every kind, from the moment it is cancelled, newest cancellation first. */
  cancelled_bookings: ApiCancelledBooking[];
  attendance: ApiAttendance;
  payments: ApiPayment[];
  workshop_purchases: ApiWorkshopPurchase[];
  open_purchases: ApiOpenPurchase[];
  /** Optional: a backend not yet redeployed does not send it. */
  paynow_pending?: PaynowPayment[];
}
