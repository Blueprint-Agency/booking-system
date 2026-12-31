"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { Link } from "@/components/ui/link";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Mail,
  Pencil,
  Phone,
  ShieldOff,
  ShieldCheck,
  Loader2,
  RotateCcw,
  AlertTriangle,
  CalendarX,
  Download,
  Trash2,
  Plus,
  ChevronRight,
} from "lucide-react";
import { toast } from "sonner";
import {
  ActionsMenu,
  Avatar,
  Badge,
  Button,
  Dialog,
  DialogFooter,
  FilterChips,
  Input,
  LIST_TOP,
  Label,
  Pagination,
  Textarea,
  UnderlineTabs,
  tabPanelProps,
  useSectionPaged,
} from "@/components/ui";
import { PackageExpiryDialog } from "@/components/clients/package-expiry-dialog";
import { CrossLocationDialog } from "@/components/clients/cross-location-dialog";
import { HomeLocationDialog } from "@/components/clients/home-location-dialog";
import { BoundInstructorDialog } from "@/components/clients/bound-instructor-dialog";
import {
  MAX_PACKAGE_BALANCE,
  PackageSetBalanceDialog,
} from "@/components/clients/package-set-balance-dialog";
import { RefundDialog } from "@/components/clients/refund-dialog";
import { PendingPaynowPayments } from "@/components/paynow/pending-payments";
import type { PaynowPayment } from "@/lib/paynow";
import { REFUND_REFUSALS } from "@/lib/refund-refusals";
import { isWantedPurchase, purchaseParam, withWantedFirst } from "@/lib/attention";
import { packageActions, type PackageAction } from "@/lib/package-actions";
import { AddPackageDialog } from "@/components/clients/add-package-dialog";
import { RemovePackageDialog } from "@/components/clients/remove-package-dialog";
import { CreditHistoryPanel } from "@/components/clients/credit-history-panel";
import { CancelBookingDialog } from "@/components/bookings/cancel-booking-dialog";
import type { StaffCancelPreview } from "@/lib/staff-cancel";
import { sourceBadge, type BookingSource } from "@/lib/class-seats";
import { creditKept, type StaffCancellation } from "@/lib/cancellations";
import { ChangeEmailDialog } from "@/components/clients/change-email-dialog";
import { EditProfileDialog } from "@/components/clients/edit-profile-dialog";
import { banEnd, BookingBanDialog } from "@/components/clients/booking-ban-dialog";
import { SendSetPasswordButton } from "@/components/access/send-set-password-button";
import { SessionsRows } from "@/components/access/sessions-panel";
import { ActionRow } from "@/components/access/action-row";
import { attendanceLine, leftToUse } from "@/lib/profile-glance";
import { runsStudio } from "@/lib/staff-role";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import {
  PAYMENT_DISPUTED_LABEL,
  paymentBadge,
  refundFailureMessage,
  refundProgressTag,
  refundReplyToast,
  type PaymentStanding,
  type RefundKind,
  type RefundProgress,
  type RefundReply,
  type SaleSold,
} from "@/lib/refund-copy";
import { downloadFile } from "@/lib/download";
import { getPortalToken } from "@/lib/portal-auth";
import { formatDate, formatRelative } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import type { ClientPackage } from "@/types";

type PackageKind = "credit_bundle" | "unlimited" | "trial" | "pt";

interface ApiPackage {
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
  /** Backend-derived; decides which list the package is in and its badge. */
  standing: PackageStanding;
  /**
   * An online payment stands behind it. False on a comp, a $0 trial and a
   * package imported from another system — none has a discount to derive.
   */
  paid_online: boolean;
  voided: boolean;
}

type PackageStanding = "running" | "dormant" | "expired" | "used_up" | "ended";

/** Running needs no badge — it is the normal state of a current package. */
const STANDING_BADGE: Partial<
  Record<PackageStanding, { label: string; tone: "neutral" | "warning" | "error" }>
> = {
  dormant: { label: "Not started", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
  used_up: { label: "Used up", tone: "neutral" },
  ended: { label: "Ended", tone: "error" },
};

interface ApiBooking {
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
interface ApiCancelledBooking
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

interface ApiPayment extends PaymentStanding {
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
  created_at: string;
}

interface ApiSaleRefund {
  purchase_id: string;
  purchase_kind: SaleSold;
  amount_sgd: string;
  payment_count: number;
  by_hand: boolean;
}

interface ApiWorkshopPurchase {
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
  refundable: boolean;
  refund_notice: string | null;
  refund_payment_count: number;
  refund_progress: RefundProgress;
  refund_amount_sgd: string;
  refund_promo_code: string | null;
  /** Paid by PayNow: the admin sends the money back themselves. */
  refund_by_hand?: boolean;
}

/**
 * A purchase the member started paying for and has not finished.
 *
 * Money the studio is holding against **nothing granted**: no plan, no place,
 * no credits. It is listed apart from the packages for exactly that reason —
 * a row among them would read as an entitlement, and the front desk would let
 * somebody into a class they have not finished paying for.
 */
interface ApiOpenPurchase {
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
  refund_progress: RefundProgress;
}

/** What one press of a Refund button answers. */
interface ApiRefundReply extends RefundReply {
  /** An unfinished purchase's reply names what went back — "2 payments returned, totalling S$120.00". */
  returned_line?: string;
}

/** The badge a purchase wears while its Refund is on its way, or none. */
function refundProgressBadge(progress: RefundProgress): ReactNode {
  const tag = refundProgressTag(progress);
  return tag && <Badge tone={tag.tone}>{tag.label}</Badge>;
}

interface ApiProfile {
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

/**
 * The backend's refusals for this page, in words an admin can act on. Every one
 * of them names a rule they can satisfy — which package, which member, which
 * address — and none of them re-derives the rule here: the backend decides, and
 * this only says so. Anything not listed falls back to the status code.
 */
const REFUSALS: Record<string, string> = {
  package_touched:
    "A class this package paid for has already been held, so it cannot be removed. Adjust the balance or the expiry instead.",
  package_has_live_bookings:
    "This package still has a booking on it. Cancel that booking, then remove the package.",
  not_complimentary:
    "Only a free package with no sale behind it can be removed. Refund this one instead.",
  trial_already_used: "This member has already had this kind of trial, so another can't be added.",
  unlimited_requires_location: "An unlimited plan needs a home studio.",
  pt_bound_requires_instructor:
    "This PT package's sessions go to one instructor — pick who.",
  email_in_use: "Another member of this studio already uses that email.",
  email_unchanged: "That is already this member's email.",
  client_blocked: "This member is blocked. Unblock them first.",
  name_required: "A name is required.",
  phone_required: "A phone number is required.",
  balance_too_large: `A package can hold at most ${MAX_PACKAGE_BALANCE.toLocaleString("en-SG")} credits or sessions.`,
  package_voided: "This package has been refunded, so it can no longer be changed.",
  booking_attended:
    "They have already been checked in to this class. Untick them on the roster first if that was a mistake.",
  not_cancellable: "This booking is no longer booked — it may already have been cancelled.",
  ...REFUND_REFUSALS,
};

/** The purchase the bell linked to (`?purchase=`): ringed so the eye lands on it. */
const WANTED_RING = "ring-2 ring-accent ring-offset-2 ring-offset-background";
/** The same on a row of a card, where a ring outside it would sit on its neighbours. */
const WANTED_ROW = "ring-2 ring-inset ring-accent";

const ACTIVITY_TABS = ["bookings", "payments", "credits"] as const;
type ActivityTab = (typeof ACTIVITY_TABS)[number];
const isActivityTab = (v: string | null): v is ActivityTab => (ACTIVITY_TABS as readonly (string | null)[]).includes(v);

/** The most the backend sends of History, of Cancelled and of payments. */
const LISTED_AT_MOST = 50;

/** Said once a list is long enough to have been cut, or its count reads as every one there is. */
function CutShort({ count, className }: { count: number; className?: string }) {
  if (count < LISTED_AT_MOST) return null;
  return <p className={cn("text-xs text-muted", className)}>Older ones may not be listed</p>;
}

/** List Price minus what was paid, as "S$12.34", or null when there's no discount. */
function discountOff(listPriceSgd: string, amountPaidSgd: string): string | null {
  const off = Number(listPriceSgd) - Number(amountPaidSgd);
  return off > 0 ? `S$${off.toFixed(2)}` : null;
}

/** Build the ClientPackage shape the shared edit dialogs expect. */
function toClientPackage(clientId: string, p: ApiPackage): ClientPackage {
  return {
    id: p.id,
    clientId,
    kind: p.kind,
    sourcePackageId: p.source_package_id ?? "",
    packageName: p.package_name,
    creditsOrSessionsRemaining: p.credits_or_sessions_remaining,
    creditsOrSessionsTotal: p.credits_or_sessions_total,
    expiresAt: p.expires_at,
    purchasedAt: p.purchased_at,
    amountPaidSgd: Number(p.amount_paid_sgd),
  };
}

export default function ClientProfilePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const { api, role } = useWorkspace();
  const timezone = useStudioZone();
  const router = useRouter();
  const canEdit = runsStudio(role);

  const [profile, setProfile] = useState<ApiProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [adjustFor, setAdjustFor] = useState<ApiPackage | null>(null);
  const [balanceFor, setBalanceFor] = useState<ApiPackage | null>(null);
  const [expiryFor, setExpiryFor] = useState<ApiPackage | null>(null);
  const [crossLocationFor, setCrossLocationFor] = useState<ApiPackage | null>(null);
  const [homeLocationFor, setHomeLocationFor] = useState<ApiPackage | null>(null);
  const [boundInstructorFor, setBoundInstructorFor] = useState<ApiPackage | null>(null);
  const [refundFor, setRefundFor] = useState<ApiPackage | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [removeFor, setRemoveFor] = useState<ApiPackage | null>(null);
  const [emailOpen, setEmailOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [workshopRefundFor, setWorkshopRefundFor] = useState<ApiWorkshopPurchase | null>(null);
  const [cancelBookingFor, setCancelBookingFor] = useState<ApiBooking | null>(null);
  const [openPurchaseRefundFor, setOpenPurchaseRefundFor] = useState<ApiOpenPurchase | null>(null);
  const [saleRefundFor, setSaleRefundFor] = useState<(ApiSaleRefund & { item_name: string }) | null>(null);
  const [banOpen, setBanOpen] = useState(false);
  const [liftingBan, liftBan] = useBusy();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [permanentDeleteOpen, setPermanentDeleteOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [showPastPackages, setShowPastPackages] = useState(false);

  // The purchase the bell linked to (`?purchase=`): scrolled to and highlighted
  // once the profile is in. Read off the address after mount rather than with
  // `useSearchParams`, which would need a Suspense boundary round the page. One
  // that nothing but a payment stands for (merch, a corporate package, an Add-On
  // bought on its own) opens Payments.
  const [wanted, setWanted] = useState<string | null>(null);
  const [tab, setTab] = useState<ActivityTab>("bookings");
  const [creditPackageId, setCreditPackageId] = useState<string | null>(null);
  useEffect(() => {
    setWanted(purchaseParam(window.location.search));
    const asked = new URLSearchParams(window.location.search).get("tab");
    if (isActivityTab(asked)) setTab(asked);
  }, []);

  // Kept in the address, so opening a receipt and pressing Back returns to Payments.
  function openTab(next: ActivityTab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "bookings") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  }

  // From a package's own row: its history, already picked, brought into view.
  function openCreditHistory(p: ApiPackage) {
    setCreditPackageId(p.id);
    openTab("credits");
    requestAnimationFrame(() => {
      document.getElementById("activity")?.scrollIntoView({ block: "start" });
      document.getElementById("activity-tab-credits")?.focus({ preventScroll: true });
    });
  }
  const wantedInPast = !!profile && !!wanted && profile.past_packages.some((p) => isWantedPurchase(p.purchase_id, wanted));
  useEffect(() => {
    if (wantedInPast) setShowPastPackages(true);
  }, [wantedInPast]);
  const wantedInPayments =
    !!profile &&
    !!wanted &&
    profile.payments.length > 0 &&
    ![...profile.packages, ...profile.past_packages, ...profile.workshop_purchases].some((p) =>
      isWantedPurchase(p.purchase_id, wanted),
    ) &&
    !profile.open_purchases.some((p) => isWantedPurchase(p.id, wanted));
  useEffect(() => {
    if (wantedInPayments) setTab("payments");
  }, [wantedInPayments]);
  // Once per link: a later refresh, or opening a tab or Past packages, must not
  // drag the page back.
  const wantedShown = useRef(false);
  useEffect(() => {
    if (!profile || !wanted || wantedShown.current) return;
    const row = document.getElementById(`purchase-${wanted}`);
    // Still inside a closed tab: this runs again once it is open.
    const shown = row?.offsetParent ? row : null;
    const target = shown ?? (wantedInPayments && tab === "payments" ? document.getElementById("activity") : null);
    if (!target) return;
    wantedShown.current = true;
    target.scrollIntoView({ block: shown ? "center" : "start" });
  }, [wanted, profile, showPastPackages, tab, wantedInPayments]);

  // Everything the studio holds about this member, for an access request.
  // Logged as a staff act on the member.
  const downloadData = async () => {
    setExporting(true);
    try {
      await downloadFile(getPortalToken, `/portal/admin/clients/${id}/export`, {
        fallbackName: `member-${id.slice(0, 8)}.zip`,
        failure: "The member's data could not be downloaded.",
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The member's data could not be downloaded.");
    } finally {
      setExporting(false);
    }
  };

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<ApiProfile>(`/portal/admin/clients/${id}`);
      setProfile(res);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 404
          ? "Customer not found."
          : err instanceof ApiError
            ? `HTTP ${err.status}`
            : "Network error",
      );
    } finally {
      setLoading(false);
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runEdit(action: () => Promise<unknown>, successMsg: string) {
    try {
      await action();
      toast.success(successMsg);
      setAdjustFor(null);
      setBalanceFor(null);
      setExpiryFor(null);
      setCrossLocationFor(null);
      setHomeLocationFor(null);
      setBoundInstructorFor(null);
      setRefundFor(null);
      setWorkshopRefundFor(null);
      setCancelBookingFor(null);
      setAddOpen(false);
      setRemoveFor(null);
      setEmailOpen(false);
      setProfileOpen(false);
      setBanOpen(false);
      setOpenPurchaseRefundFor(null);
      await load();
    } catch (err) {
      const body =
        err instanceof ApiError && err.body && typeof err.body === "object"
          ? (err.body as { error?: unknown; message?: unknown })
          : {};
      const code = body.error !== undefined ? String(body.error) : "";
      const msg =
        REFUSALS[code] ??
        // A refusal the page has no sentence for may carry the server's own.
        (body.message !== undefined ? String(body.message) : null) ??
        (err instanceof ApiError ? `Update failed (HTTP ${err.status}).` : "Update failed.");
      toast.error(msg);
    }
  }

  /**
   * Issue a Refund and say what happened. A Refund that Stripe took for
   * some payments and refused for the next is not an error — money moved — so
   * it is a warning naming how much went back. A refusal is reloaded after, so
   * a purchase refunded in another tab stops offering the button.
   */
  async function runRefund(kind: RefundKind, issue: () => Promise<ApiRefundReply>) {
    try {
      const res = await issue();
      const t = refundReplyToast(kind, res, res.returned_line);
      if (t.tone === "warning") toast.warning(t.message, { duration: 15000 });
      else toast.success(t.message);
      setRefundFor(null);
      setWorkshopRefundFor(null);
      setOpenPurchaseRefundFor(null);
      setSaleRefundFor(null);
    } catch (err) {
      toast.error(refundFailureMessage(err instanceof ApiError ? err.body : null));
    }
    await load();
  }

  function onPackageAction(action: PackageAction, p: ApiPackage) {
    const open: Record<PackageAction, (p: ApiPackage) => void> = {
      balance: setBalanceFor,
      expiry: setExpiryFor,
      cross_location: setCrossLocationFor,
      home_location: setHomeLocationFor,
      bound_instructor: setBoundInstructorFor,
      adjust: setAdjustFor,
      refund: setRefundFor,
      remove: setRemoveFor,
    };
    open[action](p);
  }

  const blocked = Boolean(profile?.deleted_at);

  return (
    <div>
      <Link
        href="/admin/customers"
        className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> All customers
      </Link>

      {loading && !profile ? (
        <div className="flex items-center justify-center gap-2 py-20 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading customer…
        </div>
      ) : !profile ? (
        <LoadFailure
          what="the customer"
          detail={error ?? undefined}
          onRetry={load}
          className="rounded-lg border border-border bg-card"
        />
      ) : (
        <div className="space-y-6">
          {/* A refresh after a save that failed must not hide the page: it would
              read as the save failing, and a sale would be recorded twice. */}
          {error && (
            <LoadFailure
              what="the customer"
              variant="inline"
              sentence="Couldn't refresh this page, so it may be out of date. If you just saved a change, check it here before saving it again."
              detail={error}
              onRetry={load}
            />
          )}

          {!canEdit && (
            <div className="rounded-lg border border-border bg-paper/60 px-3 py-2 text-xs text-muted">
              Read-only view — only admins can modify customer packages and credits.
            </div>
          )}

          {profile.deleted_at && (
            <div className="flex flex-wrap items-start gap-3 rounded-lg border border-error/30 bg-error/5 px-4 py-3 text-sm">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-error" />
              <div className="min-w-0 flex-1 basis-48">
                <div className="font-medium text-error">
                  Blocked {formatRelative(profile.deleted_at)}
                </div>
                <div className="mt-0.5 text-xs text-muted">
                  This customer cannot sign in. Bookings, packages, and credit
                  history are preserved. Admins can unblock them.
                </div>
              </div>
              {canEdit && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={restoring}
                  onClick={async () => {
                    if (!api) return;
                    setRestoring(true);
                    try {
                      await api.post(`/portal/admin/clients/${id}/restore`, {});
                      toast.success("Customer unblocked.");
                      await load();
                    } catch (err) {
                      toast.error(
                        err instanceof ApiError
                          ? `Unblock failed (HTTP ${err.status}).`
                          : "Unblock failed.",
                      );
                    } finally {
                      setRestoring(false);
                    }
                  }}
                >
                  {restoring ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                  Unblock
                </Button>
              )}
            </div>
          )}

          {!blocked && profile.booking_ban && (
            <div className="flex flex-wrap items-start gap-3 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm">
              <CalendarX className="mt-0.5 h-4 w-4 shrink-0 text-ink" />
              <div className="min-w-0 flex-1 basis-48">
                <div className="font-medium text-ink">
                  Banned from booking until {banEnd(timezone, profile.booking_ban.until)}
                </div>
                <div className="mt-0.5 text-xs break-words text-muted">
                  {profile.booking_ban.reason ? `Reason: ${profile.booking_ban.reason}. ` : ""}
                  They can still sign in and cancel. Staff can still book them in.
                </div>
              </div>
              {canEdit && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={liftingBan}
                  onClick={() =>
                    liftBan(() => runEdit(() => api!.del(`/portal/admin/clients/${id}/booking-ban`), "Booking ban lifted."))
                  }
                >
                  {liftingBan ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                  Lift ban
                </Button>
              )}
            </div>
          )}

          {/* Who they are, what they have left, what is next and how they turn up:
              what the front desk reads first. Everything that changes their
              account sits in the side column, away from the name. */}
          <header className="overflow-hidden rounded-lg border border-border bg-card shadow-soft">
            <div className="flex flex-wrap items-center gap-4 p-4 sm:p-5">
              <Avatar name={profile.name} src={profile.photo_url} size={56} className="text-sm" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-xl font-semibold break-words text-ink sm:text-2xl">
                    {profile.name}
                  </h1>
                  {profile.deleted_at ? (
                    <Badge tone="error">
                      <ShieldOff className="mr-1 h-3 w-3" /> Blocked
                    </Badge>
                  ) : profile.booking_ban ? (
                    <Badge tone="warning">
                      <CalendarX className="mr-1 h-3 w-3" /> Booking ban
                    </Badge>
                  ) : (
                    <Badge tone="sage">
                      <ShieldCheck className="mr-1 h-3 w-3" /> Active
                    </Badge>
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-muted">
                  <a
                    href={`mailto:${profile.email}`}
                    className="inline-flex min-w-0 items-center gap-1.5 break-all hover:text-ink"
                  >
                    <Mail className="h-3.5 w-3.5 shrink-0" /> {profile.email}
                  </a>
                  {profile.phone ? (
                    <a
                      href={`tel:${profile.phone.replace(/[^+\d]/g, "")}`}
                      className="inline-flex items-center gap-1.5 hover:text-ink"
                    >
                      <Phone className="h-3.5 w-3.5 shrink-0" /> {profile.phone}
                    </a>
                  ) : canEdit && !blocked ? (
                    <button
                      type="button"
                      onClick={() => setProfileOpen(true)}
                      className="inline-flex items-center gap-1.5 font-medium text-accent underline-offset-2 hover:underline"
                    >
                      <Phone className="h-3.5 w-3.5 shrink-0" /> Add phone
                    </button>
                  ) : null}
                </div>
              </div>
              {canEdit && !blocked && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="w-full max-sm:min-h-[44px] sm:w-auto"
                  onClick={() => setProfileOpen(true)}
                >
                  <Pencil className="h-3.5 w-3.5" /> Edit profile
                </Button>
              )}
            </div>
            <GlanceStrip profile={profile} />
          </header>

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start">
            {/* A container: its rows lay out by the room this column has, which at
                lg is narrower than a tablet's whole screen. On the column and not
                on each card, so an open menu is never under the next card. */}
            <div className="@container min-w-0 space-y-6">
              {/* Paid by PayNow, they say: nothing is granted until an admin confirms it. */}
              {canEdit && (profile.paynow_pending ?? []).length > 0 && (
                <Section bare title="PayNow payments to confirm" count={profile.paynow_pending!.length}>
                  <PendingPaynowPayments payments={profile.paynow_pending!} onChanged={load} />
                </Section>
              )}

              {/* Unfinished purchases — money held against nothing granted.
                  First, because it is the thing a member's arrival at the front
                  desk turns into a question. */}
              {profile.open_purchases.length > 0 && (
                <Section bare title="Partial payments" count={profile.open_purchases.length}>
                  <OpenPurchaseList
                    purchases={profile.open_purchases}
                    canEdit={canEdit}
                    onRefund={setOpenPurchaseRefundFor}
                    wanted={wanted}
                  />
                </Section>
              )}

              <Section
                title="Packages & memberships"
                count={profile.packages.length}
                aside={
                  // Beside the wallet it lands in, not among the account actions.
                  canEdit && !blocked ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="max-sm:min-h-[44px]"
                      onClick={() => setAddOpen(true)}
                    >
                      <Plus className="h-3.5 w-3.5" /> Add package
                    </Button>
                  ) : null
                }
              >
                {profile.packages.length === 0 ? (
                  <EmptyLine>No current packages.</EmptyLine>
                ) : (
                  <PackageList
                    list={profile.packages}
                    canEdit={canEdit}
                    onAction={onPackageAction}
                    onHistory={openCreditHistory}
                    wanted={wanted}
                    noun="current packages"
                  />
                )}
                {/* Folded away until asked for. A past package keeps its
                    actions: an expired pack can still be extended or refunded. */}
                {profile.past_packages.length > 0 && (
                  <div className="border-t border-border">
                    <button
                      type="button"
                      onClick={() => setShowPastPackages((v) => !v)}
                      className="flex min-h-[44px] w-full items-center gap-1.5 rounded-b-lg px-4 text-left text-sm font-medium text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent sm:px-5"
                      aria-expanded={showPastPackages}
                    >
                      <ChevronRight
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                          showPastPackages && "rotate-90",
                        )}
                      />
                      Past packages ({profile.past_packages.length})
                      <span className="hidden font-normal sm:inline">· expired, used up or refunded</span>
                    </button>
                    {showPastPackages && (
                      <div className="border-t border-border">
                        <PackageList
                          list={profile.past_packages}
                          canEdit={canEdit}
                          onAction={onPackageAction}
                          onHistory={openCreditHistory}
                          wanted={wanted}
                          noun="past packages"
                        />
                      </div>
                    )}
                  </div>
                )}
              </Section>

              {/* What they booked, what they paid and what their credits did:
                  three lists that only grow, so one card shows one at a time. */}
              <section
                id="activity"
                aria-label="Activity"
                className="scroll-mt-20 overflow-hidden rounded-lg border border-border bg-card shadow-soft"
              >
                <UnderlineTabs
                  label="Activity"
                  id="activity"
                  value={tab}
                  onChange={openTab}
                  tabs={[
                    { value: "bookings", label: "Bookings" },
                    { value: "payments", label: "Payments", count: profile.payments.length },
                    { value: "credits", label: "Credit history" },
                  ]}
                />
                {/* Hidden rather than unmounted, so coming back finds the same
                    filter and page. Credit history is read only when opened. */}
                <div {...tabPanelProps("activity", "bookings")} hidden={tab !== "bookings"}>
                  <BookingsPanel
                    upcoming={profile.upcoming_bookings}
                    past={profile.past_bookings}
                    cancelled={profile.cancelled_bookings}
                    onCancel={canEdit ? setCancelBookingFor : undefined}
                  />
                </div>
                <div {...tabPanelProps("activity", "payments")} hidden={tab !== "payments"}>
                  <PaymentsPanel
                    payments={profile.payments}
                    wanted={wanted}
                    onRefund={
                      canEdit
                        ? (p) => p.sale_refund && setSaleRefundFor({ ...p.sale_refund, item_name: p.item_name })
                        : null
                    }
                  />
                </div>
                {tab === "credits" && (
                  <div {...tabPanelProps("activity", "credits")}>
                    <CreditHistoryPanel
                      clientId={id}
                      packages={[...profile.packages, ...profile.past_packages]}
                      packageId={creditPackageId}
                      onPackageChange={setCreditPackageId}
                      refreshKey={profile}
                    />
                  </div>
                )}
              </section>

              {profile.workshop_purchases.length > 0 && (
                <Section title="Workshop purchases" count={profile.workshop_purchases.length}>
                  <WorkshopPurchaseList
                    purchases={profile.workshop_purchases}
                    canEdit={canEdit}
                    onRefund={setWorkshopRefundFor}
                    wanted={wanted}
                  />
                </Section>
              )}

            </div>

            <aside className="min-w-0 space-y-6">
              <DetailsCard profile={profile} />

              <Section title="Account & access">
                <div className="divide-y divide-border overflow-hidden rounded-b-lg">
                  {/* Read again when the block state changes: blocking ends their sessions too. */}
                  <SessionsRows
                    path={`/portal/admin/clients/${id}`}
                    canRevoke={canEdit}
                    refreshKey={profile.deleted_at}
                  />
                  {canEdit && !blocked && (
                    <ActionRow icon={Mail} label="Change email" onClick={() => setEmailOpen(true)} />
                  )}
                  {canEdit && !blocked && <SendSetPasswordButton clientId={id} email={profile.email} />}
                  {canEdit && (
                    <ActionRow
                      icon={Download}
                      busy={exporting}
                      label="Download data"
                      hint="Everything the studio holds, as a .zip"
                      onClick={downloadData}
                    />
                  )}
                  {/* Apart from the everyday ones, mildest first. */}
                  {canEdit && (
                    <div role="group" aria-labelledby="restrict-heading">
                      <h3 id="restrict-heading" className="px-4 pb-1 pt-4 text-xs font-medium text-muted sm:px-5">
                        Restrict or remove
                      </h3>
                      {!blocked && (
                        <ActionRow
                          icon={CalendarX}
                          label={profile.booking_ban ? "Change booking ban" : "Ban from booking"}
                          hint={
                            profile.booking_ban
                              ? "Sets a new number of days, counted from now"
                              : "For a number of days. Keeps their account and bookings"
                          }
                          onClick={() => setBanOpen(true)}
                        />
                      )}
                      {!blocked && (
                        <ActionRow
                          icon={ShieldOff}
                          danger
                          label="Block"
                          hint="Stops them signing in. Their history is kept"
                          onClick={() => setDeleteOpen(true)}
                        />
                      )}
                      <ActionRow
                        icon={Trash2}
                        danger
                        label="Delete permanently"
                        hint="Removes them for good. Cannot be undone"
                        onClick={() => setPermanentDeleteOpen(true)}
                      />
                    </div>
                  )}
                </div>
              </Section>
            </aside>
          </div>
        </div>
      )}

      {canEdit && adjustFor && (
        <AdjustmentDialog
          pkg={adjustFor}
          onSubmit={(delta, reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${adjustFor.id}/adjust`, {
                  delta,
                  reason,
                }),
              "Balance adjusted.",
            )
          }
          onClose={() => setAdjustFor(null)}
        />
      )}

      {canEdit && balanceFor && (
        <PackageSetBalanceDialog
          pkg={toClientPackage(id, balanceFor)}
          onSave={(newBal, reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${balanceFor.id}/balance`, {
                  balance: newBal,
                  reason,
                }),
              "Balance updated.",
            )
          }
          onClose={() => setBalanceFor(null)}
        />
      )}

      {canEdit && expiryFor && (
        <PackageExpiryDialog
          pkg={toClientPackage(id, expiryFor)}
          onSave={(newExp, reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${expiryFor.id}/expiry`, {
                  expires_at: newExp,
                  reason,
                }),
              "Expiry updated.",
            )
          }
          onClose={() => setExpiryFor(null)}
        />
      )}

      {canEdit && crossLocationFor && (
        <CrossLocationDialog
          packageName={crossLocationFor.package_name}
          currentPaidSgd={crossLocationFor.cross_location_paid_sgd}
          onSave={(payload) =>
            runEdit(
              () =>
                api!.post(
                  `/portal/admin/clients/${id}/packages/${crossLocationFor.id}/cross-location`,
                  payload,
                ),
              "Cross-Location Add-On updated.",
            )
          }
          onClose={() => setCrossLocationFor(null)}
        />
      )}

      {canEdit && homeLocationFor && (
        <HomeLocationDialog
          packageName={homeLocationFor.package_name}
          currentLocation={homeLocationFor.unlimited_location}
          onSave={(locationId, reason) =>
            runEdit(
              () =>
                api!.post(
                  `/portal/admin/clients/${id}/packages/${homeLocationFor.id}/location`,
                  { location_id: locationId, reason },
                ),
              "Home studio moved. Existing bookings are unchanged.",
            )
          }
          onClose={() => setHomeLocationFor(null)}
        />
      )}

      {canEdit && boundInstructorFor && (
        <BoundInstructorDialog
          packageName={boundInstructorFor.package_name}
          currentInstructor={boundInstructorFor.bound_instructor}
          onSave={(instructorId, reason) =>
            runEdit(
              () =>
                api!.post(
                  `/portal/admin/clients/${id}/packages/${boundInstructorFor.id}/bound-instructor`,
                  { instructor_id: instructorId, reason },
                ),
              "Bound instructor updated. Scheduled sessions are unchanged.",
            )
          }
          onClose={() => setBoundInstructorFor(null)}
        />
      )}

      {canEdit && refundFor && (
        <RefundDialog
          packageName={refundFor.package_name}
          facts={{
            kind: "package",
            amountSgd: refundFor.refund_amount_sgd,
            crossLocationPaidSgd: refundFor.cross_location_paid_sgd,
            includesAddOn: refundFor.refund_includes_add_on,
            upcomingBookingCount: refundFor.refund_upcoming_booking_count,
            promoCode: refundFor.refund_promo_code,
          }}
          notice={refundFor.refund_notice}
          paymentCount={refundFor.refund_payment_count}
          byHand={refundFor.refund_by_hand}
          onConfirm={(reason) =>
            runRefund("package", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/clients/${id}/packages/${refundFor.id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setRefundFor(null)}
        />
      )}

      {canEdit && workshopRefundFor && (
        <RefundDialog
          packageName={workshopRefundFor.workshop_name}
          facts={{
            kind: "workshop",
            amountSgd: workshopRefundFor.refund_amount_sgd,
            promoCode: workshopRefundFor.refund_promo_code,
          }}
          notice={workshopRefundFor.refund_notice}
          paymentCount={workshopRefundFor.refund_payment_count}
          byHand={workshopRefundFor.refund_by_hand}
          onConfirm={(reason) =>
            runRefund("workshop", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/clients/${id}/workshop-bookings/${workshopRefundFor.booking_id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setWorkshopRefundFor(null)}
        />
      )}

      {canEdit && profile && (
        <CancelBookingDialog
          role="admin"
          target={
            cancelBookingFor?.cancel_preview
              ? {
                  bookingId: cancelBookingFor.booking_id,
                  name: profile.name,
                  detail: bookingWhat(timezone, cancelBookingFor),
                  preview: cancelBookingFor.cancel_preview,
                }
              : null
          }
          onClose={() => setCancelBookingFor(null)}
          onCancelled={() => {
            toast.success("Booking cancelled.");
            setCancelBookingFor(null);
            void load();
          }}
          onRefused={() => void load()}
        />
      )}

      {canEdit && addOpen && profile && (
        <AddPackageDialog
          memberName={profile.name}
          onAdd={(payload) =>
            runEdit(
              () => api!.post(`/portal/admin/clients/${id}/packages`, payload),
              "Package added. The receipt is in the customer’s account.",
            )
          }
          onClose={() => setAddOpen(false)}
        />
      )}

      {canEdit && removeFor && (
        <RemovePackageDialog
          packageName={removeFor.package_name}
          onConfirm={(reason) =>
            runEdit(
              () =>
                api!.post(`/portal/admin/clients/${id}/packages/${removeFor.id}/remove`, {
                  reason,
                }),
              "Free package removed.",
            )
          }
          onClose={() => setRemoveFor(null)}
        />
      )}

      {canEdit && emailOpen && profile && (
        <ChangeEmailDialog
          memberName={profile.name}
          currentEmail={profile.email}
          onSave={(email) =>
            runEdit(
              () => api!.post(`/portal/admin/clients/${id}/email`, { email }),
              "Email changed. The member signs in with the new address.",
            )
          }
          onClose={() => setEmailOpen(false)}
        />
      )}

      {canEdit && profileOpen && profile && (
        <EditProfileDialog
          current={{ name: profile.name, phone: profile.phone, gender: profile.gender }}
          onSave={(edit) =>
            runEdit(
              () => api!.patch(`/portal/admin/clients/${id}/profile`, edit),
              "Profile saved.",
            )
          }
          onClose={() => setProfileOpen(false)}
        />
      )}

      {canEdit && banOpen && profile && (
        <BookingBanDialog
          name={profile.name}
          current={profile.booking_ban ?? null}
          onSave={(ban) =>
            runEdit(
              () => api!.put(`/portal/admin/clients/${id}/booking-ban`, ban),
              `Banned from booking for ${ban.days} ${ban.days === 1 ? "day" : "days"}.`,
            )
          }
          onClose={() => setBanOpen(false)}
        />
      )}

      {/* An unfinished purchase. Aimed at the Purchase itself, because
          there is no plan and no booking to aim it at. The reply names how many
          payments went back and what they totalled, so an admin can reconcile
          it against the statement without opening the provider's dashboard. */}
      {canEdit && openPurchaseRefundFor && (
        <RefundDialog
          packageName={openPurchaseRefundFor.item_name}
          facts={{ kind: "unfinished", amountSgd: openPurchaseRefundFor.paid_sgd }}
          notice={null}
          paymentCount={openPurchaseRefundFor.refund_payment_count}
          onConfirm={(reason) =>
            // The reply carries the backend's own sentence — "2 payments
            // returned, totalling S$120.00". The number of lines the statement
            // will grow by is the thing an admin has to reconcile, and it is
            // not derivable from the amount alone.
            runRefund("unfinished", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/purchases/${openPurchaseRefundFor.id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setOpenPurchaseRefundFor(null)}
        />
      )}

      {/* Merch, a corporate package or an Add-On bought on its own: nothing on
          this page stands for it but its payment. */}
      {canEdit && saleRefundFor && (
        <RefundDialog
          packageName={saleRefundFor.item_name}
          facts={{ kind: "sale", amountSgd: saleRefundFor.amount_sgd, sold: saleRefundFor.purchase_kind }}
          notice={null}
          paymentCount={saleRefundFor.payment_count}
          byHand={saleRefundFor.by_hand}
          onConfirm={(reason) =>
            runRefund("sale", () =>
              api!.post<ApiRefundReply>(
                `/portal/admin/clients/${id}/purchases/${saleRefundFor.purchase_id}/refund`,
                { reason },
              ),
            )
          }
          onClose={() => setSaleRefundFor(null)}
        />
      )}

      {canEdit && deleteOpen && profile && (
        <BlockClientDialog
          email={profile.email}
          name={profile.name}
          onClose={() => setDeleteOpen(false)}
          onConfirm={async () => {
            if (!api) return;
            try {
              await api.del(`/portal/admin/clients/${id}`);
              toast.success("Customer blocked.");
              setDeleteOpen(false);
              await load();
            } catch (err) {
              toast.error(
                err instanceof ApiError
                  ? `Block failed (HTTP ${err.status}).`
                  : "Block failed.",
              );
            }
          }}
        />
      )}

      {canEdit && permanentDeleteOpen && profile && (
        <DeleteClientDialog
          email={profile.email}
          name={profile.name}
          exporting={exporting}
          onDownload={downloadData}
          onClose={() => setPermanentDeleteOpen(false)}
          onConfirm={async () => {
            if (!api) return;
            try {
              await api.del(`/portal/admin/clients/${id}/permanently`);
              toast.success("Customer deleted.");
              router.replace("/admin/customers");
            } catch (err) {
              toast.error(
                err instanceof ApiError
                  ? `Delete failed (HTTP ${err.status}).`
                  : "Delete failed.",
              );
            }
          }}
        />
      )}
    </div>
  );
}

/**
 * One card for every block on the page: title, count, one action, then its rows.
 * `bare` leaves out the card, for a list whose items are cards themselves.
 */
function Section({
  title,
  count,
  aside,
  bare,
  children,
}: {
  title: string;
  /** Left out at zero: the line beneath says there are none. */
  count?: number;
  aside?: ReactNode;
  bare?: boolean;
  children: ReactNode;
}) {
  return (
    // Not overflow-hidden: a row's menu opens past the card's edge.
    <section className={cn(!bare && "rounded-lg border border-border bg-card shadow-soft")}>
      <header
        className={cn("flex items-center gap-2", bare ? "mb-3" : "min-h-14 border-b border-border px-4 py-2 sm:px-5")}
      >
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        {!!count && (
          <span className="rounded-full bg-warm px-2 py-0.5 text-xs font-medium tabular-nums text-muted">
            {count}
          </span>
        )}
        {aside && <div className="ml-auto flex items-center gap-2">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

/** Nothing here yet — one quiet line, not a card-sized hole in the page. */
function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="px-4 py-4 text-sm text-muted sm:px-5">{children}</p>;
}

/** A pager under a grid of cards, which has no card of its own to sit in. */
const GRID_PAGER = "mt-3 rounded-lg border border-border bg-card";

/**
 * The three things asked at the front desk: what they have left, when they are
 * next in, and how they turn up. Attendance is over every booking ever — the
 * backend counts, not the lists below.
 */
function GlanceStrip({ profile }: { profile: ApiProfile }) {
  const timezone = useStudioZone();
  const left = leftToUse(profile.packages);
  const next = profile.upcoming_bookings.find((b) => b.starts_at);
  const attendance = attendanceLine(profile.attendance);
  const past = profile.past_packages.length;
  const lastVisit = profile.attendance.last_attended_at;
  const cells: { label: string; value: string; detail: ReactNode }[] = [
    {
      label: "Left to use",
      value: left?.value ?? "No current package",
      detail: left ? (
        <>
          {left.firstEnds
            ? `${profile.packages.length - left.onHold > 1 ?"First ends" : "Ends"} ${formatDate(timezone, left.firstEnds, "d MMM yyyy")}`
            : left.onHold < profile.packages.length && "No end date yet"}
          {left.onHold > 0 && (
            <span className="block text-warning-ink">
              {left.onHold} {left.onHold === 1 ? "package" : "packages"} on hold: payment disputed
            </span>
          )}
        </>
      ) : past > 0 ? (
        `${past} past ${past === 1 ? "package" : "packages"}`
      ) : (
        "Never had one"
      ),
    },
    {
      label: "Next booking",
      value: next?.starts_at ? atTime(timezone, next.starts_at, "EEE d MMM, h:mma") : "Nothing booked",
      detail: next && [bookingTitle(next), next.location].filter(Boolean).join(" · "),
    },
    {
      label: "Attendance",
      value: attendance.value,
      detail: (
        <>
          {attendance.parts.map((p, i) => (
            <span key={p.text}>
              {i > 0 && " · "}
              <span className={cn(p.warn && "font-medium text-warning-ink")}>{p.text}</span>
            </span>
          ))}
          {lastVisit && ` · last visit ${formatDate(timezone, lastVisit, "d MMM yyyy")}`}
        </>
      ),
    },
  ];
  return (
    <dl className="grid divide-y divide-border border-t border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      {cells.map((c) => (
        <div key={c.label} className="min-w-0 px-4 py-3 sm:px-5">
          <dt className="text-xs text-muted">{c.label}</dt>
          <dd className="mt-0.5 break-words text-base font-semibold tabular-nums text-ink">{c.value}</dd>
          {c.detail && <dd className="break-words text-xs text-muted">{c.detail}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** The quieter facts about the member, out of the header so it stays short. */
function DetailsCard({ profile }: { profile: ApiProfile }) {
  const timezone = useStudioZone();
  const rows: { label: string; value: ReactNode }[] = [
    { label: "Joined", value: formatDate(timezone, profile.joined_at, "d MMM yyyy") },
  ];
  const firstVisit = profile.attendance.first_attended_at;
  if (firstVisit) rows.push({ label: "First visit", value: formatDate(timezone, firstVisit, "d MMM yyyy") });
  // Prefer not to say is shown, not hidden: "not said" is an answer, and
  // hiding it would read as "never asked".
  if (profile.gender) {
    rows.push({ label: "Gender", value: GENDER_LABEL[profile.gender] });
  }
  if (profile.dob) rows.push({ label: "Born", value: formatDate(timezone, profile.dob, "d MMM yyyy") });
  if (profile.referred_by) {
    rows.push({
      label: "Referred by",
      value: (
        <Link
          href={`/admin/customers/${profile.referred_by.id}`}
          className="text-accent underline-offset-2 hover:underline"
        >
          {profile.referred_by.name}
        </Link>
      ),
    });
  }
  return (
    <Section title="Details">
      <dl className="px-4 py-2 text-sm sm:px-5">
        {rows.map((r) => (
          <div key={r.label} className="flex items-baseline justify-between gap-3 py-1.5">
            <dt className="text-muted">{r.label}</dt>
            <dd className="min-w-0 truncate text-right text-ink">{r.value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

function PackageList({
  list,
  canEdit,
  onAction,
  onHistory,
  wanted,
  noun,
}: {
  list: ApiPackage[];
  canEdit: boolean;
  onAction: (action: PackageAction, p: ApiPackage) => void;
  onHistory: (p: ApiPackage) => void;
  wanted: string | null;
  noun: string;
}) {
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(list, wanted, (p) => p.purchase_id));
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <ul className="divide-y divide-border">
        {visible.map((p) => (
          <PackageRow
            key={p.id}
            p={p}
            canEdit={canEdit}
            onAction={onAction}
            onHistory={onHistory}
            wanted={wanted}
          />
        ))}
      </ul>
      <Pagination {...pagination} noun={noun} />
    </>
  );
}

const KIND_BADGE: Record<PackageKind, { label: string; tone: "accent" | "warning" | "sage" | "cyan" }> = {
  credit_bundle: { label: "Credit", tone: "accent" },
  unlimited: { label: "Unlimited", tone: "warning" },
  trial: { label: "Trial", tone: "sage" },
  pt: { label: "PT", tone: "cyan" },
};

function PackageRow({
  p,
  canEdit,
  onAction,
  onHistory,
  wanted,
}: {
  p: ApiPackage;
  canEdit: boolean;
  onAction: (action: PackageAction, p: ApiPackage) => void;
  onHistory: (p: ApiPackage) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const actions = canEdit ? packageActions(p) : [];
  const kind = KIND_BADGE[p.kind];
  const standing = STANDING_BADGE[p.standing];
  const current = p.standing === "running" || p.standing === "dormant";

  const remaining = p.credits_or_sessions_remaining;
  const total = p.credits_or_sessions_total;
  const share = remaining !== null && total ? Math.max(0, Math.min(1, remaining / total)) : null;
  const unit = p.kind === "pt" ? "sessions" : "credits";

  const validity = p.expires_at
    ? `${p.standing === "expired" ? "Expired" : "Valid until"} ${formatDate(timezone, p.expires_at, "d MMM yyyy")}`
    : p.dormant
      ? "Starts at first booking"
      : "No expiry";

  return (
    // What it is, then what is left, then what can be done; the last two drop
    // under the first where the column is narrow.
    <li
      id={p.purchase_id ? `purchase-${p.purchase_id}` : undefined}
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5 @xl:flex-nowrap sm:px-5",
        isWantedPurchase(p.purchase_id, wanted) && WANTED_ROW,
      )}
    >
      <div className="min-w-0 flex-1 basis-full @xl:basis-auto">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <div className="mr-0.5 min-w-0 break-words text-sm font-semibold text-ink">{p.package_name}</div>
          <Badge tone={kind.tone}>{kind.label}</Badge>
          {/* An Unlimited or PT trial: its kind badge says what it is, this
              that it was sold as a trial. A Credit Bundle trial's kind badge
              already says Trial. */}
          {p.is_trial && p.kind !== "trial" && <Badge tone="sage">Trial</Badge>}
          {/* Said here, because "paid S$0" below reads as a full
              discount otherwise, and this one was a gift. */}
          {p.complimentary && <Badge tone="neutral">Gift</Badge>}
          {standing && <Badge tone={standing.tone}>{standing.label}</Badge>}
          {refundProgressBadge(p.refund_progress)}
          {p.payment_disputed && <Badge tone="warning">{PAYMENT_DISPUTED_LABEL}</Badge>}
        </div>
        <div className="mt-1 space-y-0.5 text-xs text-muted">
          <div>
            {validity}
            {p.unlimited_location ? ` · ${p.unlimited_location.name}` : ""}
            {p.cross_location_paid_sgd !== null
              ? ` · both studios (Add-On S$${p.cross_location_paid_sgd})`
              : ""}
          </div>
          {/* Stated on every PT Package, open ones included — "open to any
              instructor" is a fact about the package, and an absent line would
              read as one nobody had checked. */}
          {p.kind === "pt" && (
            <div>
              {p.bound_instructor
                ? `Sessions with ${p.bound_instructor.name}`
                : "Open to any instructor"}
            </div>
          )}
          {/* List Price and the money off derived from it. That figure is NOT
              stored and NOT sent — a third number would be free to disagree with
              the two that matter. A package with no online payment behind it and
              not given free (one brought over when the studio moved here) shows
              what the old system recorded, with no discount derived. */}
          {!p.paid_online && !p.complimentary ? (
            <div>
              Bought {formatDate(timezone, p.purchased_at, "d MMM yyyy")} · paid S${p.amount_paid_sgd} · no
              online payment on record
            </div>
          ) : (
            <div>
              Bought {formatDate(timezone, p.purchased_at, "d MMM yyyy")} · List S${p.list_price_sgd} · paid S$
              {p.amount_paid_sgd}
              {discountOff(p.list_price_sgd, p.amount_paid_sgd) && (
                <span className="text-ink">
                  {" "}
                  · {discountOff(p.list_price_sgd, p.amount_paid_sgd)} off
                </span>
              )}
              {p.promo_code && (
                <span>
                  {" "}
                  · code <span className="text-ink">{p.promo_code}</span>
                </span>
              )}
            </div>
          )}
        </div>

        {/* The attended notice sits on the row itself, beside the Refund action,
            and again in the dialog. It is a notice and not a gate (§14). */}
        {p.refundable && p.refund_notice && (
          <div className="mt-1 flex items-start gap-1 text-xs text-warning-ink">
            <AlertTriangle className="mt-px h-3 w-3 shrink-0" /> {p.refund_notice}
          </div>
        )}
      </div>

      {/* The balance is what the front desk came here for, so it is the
          largest thing on the row. */}
      <div className="min-w-0 flex-1 @xl:w-36 @xl:flex-none">
        {remaining !== null ? (
          <div className="flex items-baseline gap-1">
            <span className="text-xl font-semibold tabular-nums text-ink">{remaining}</span>
            {total !== null && <span className="text-sm tabular-nums text-muted">/ {total}</span>}
            <span className="ml-1 text-xs text-muted">{unit} left</span>
          </div>
        ) : (
          <div className="text-xl font-semibold text-ink">Unlimited</div>
        )}
        {share !== null && (
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-warm">
            <div
              className={cn(
                "h-full rounded-full",
                !current ? "bg-muted/40" : remaining !== null && remaining <= 1 ? "bg-warning" : "bg-accent",
              )}
              style={{ width: `${share * 100}%` }}
            />
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="text-accent max-sm:min-h-[44px]"
          aria-label={`Credit history of ${p.package_name}`}
          onClick={() => onHistory(p)}
        >
          History
        </Button>
        {actions.length > 0 && (
          <ActionsMenu
            label={`Actions for ${p.package_name}`}
            actions={actions.map((a) => ({
              key: a.action,
              label: a.label,
              danger: a.action === "refund" || a.action === "remove",
              onSelect: () => onAction(a.action, p),
            }))}
          />
        )}
      </div>
    </li>
  );
}

function OpenPurchaseList({
  purchases,
  canEdit,
  onRefund,
  wanted,
}: {
  purchases: ApiOpenPurchase[];
  canEdit: boolean;
  onRefund: (p: ApiOpenPurchase) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(purchases, wanted));
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <div className="grid gap-3 @xl:grid-cols-2">
        {visible.map((p) => (
          <div
            key={p.id}
            id={`purchase-${p.id}`}
            className={cn(
              "rounded-lg border border-warning/40 bg-warning/5 px-4 py-4 shadow-soft sm:px-5",
              isWantedPurchase(p.id, wanted) && WANTED_RING,
            )}
          >
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-ink">{p.item_name}</p>
                {p.refund_progress !== "none" && (
                  <div className="mt-1">{refundProgressBadge(p.refund_progress)}</div>
                )}
                <p className="mt-1 text-xs text-muted">
                  S${p.paid_sgd} paid of S${p.total_sgd}
                  {p.part_paid_at ? ` · since ${formatDate(timezone, p.part_paid_at)}` : ""}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="text-lg font-semibold text-ink">S${p.outstanding_sgd}</p>
                <p className="text-xs uppercase tracking-wider text-muted">Outstanding</p>
              </div>
            </div>
            <p className="mt-3 flex items-start gap-1.5 text-xs text-ink">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-warning-ink" />
              <span>
                Grants nothing — no plan, no credits, no place held. Do not check this member
                in against it.
              </span>
            </p>
            {/* The money's only way out. Nothing was delivered, so there
                is no plan to void and no booking to cancel — the refund closes
                the purchase and that is all it does. */}
            {canEdit && p.refund_progress !== "processing" && (
              <div className="mt-3 flex justify-end">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onRefund(p)}
                  className="text-error hover:bg-error/10 hover:text-error"
                >
                  Refund S${p.paid_sgd}
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>
      <Pagination {...pagination} noun="purchases" className={GRID_PAGER} />
    </>
  );
}

function WorkshopPurchaseList({
  purchases,
  canEdit,
  onRefund,
  wanted,
}: {
  purchases: ApiWorkshopPurchase[];
  canEdit: boolean;
  onRefund: (w: ApiWorkshopPurchase) => void;
  wanted: string | null;
}) {
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(purchases, wanted, (w) => w.purchase_id));
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <ul className="divide-y divide-border">
        {visible.map((w) => (
          <li
            key={w.booking_id}
            id={w.purchase_id ? `purchase-${w.purchase_id}` : undefined}
            className={cn(
              "flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5 @lg:flex-nowrap sm:px-5",
              isWantedPurchase(w.purchase_id, wanted) && WANTED_ROW,
            )}
          >
            <div className="min-w-0 flex-1 basis-full @lg:basis-auto">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <div className="mr-0.5 min-w-0 break-words text-sm font-semibold text-ink">{w.workshop_name}</div>
                {w.cancelled && w.refund_progress === "none" && (
                  <Badge tone="warning">Cancelled · not refunded</Badge>
                )}
                {refundProgressBadge(w.refund_progress)}
                {w.tier_name && <span className="text-xs text-muted">{w.tier_name}</span>}
              </div>
              <div className="mt-1 text-xs text-muted">
                List S${w.list_price_sgd} · paid S${w.amount_paid_sgd}
                {discountOff(w.list_price_sgd, w.amount_paid_sgd) && (
                  <span className="text-ink">
                    {" "}
                    · {discountOff(w.list_price_sgd, w.amount_paid_sgd)} off
                  </span>
                )}
              </div>
              {/* Same notice-not-gate treatment as the package rows (§14). */}
              {w.refundable && w.refund_notice && (
                <div className="mt-1 flex items-start gap-1 text-xs text-warning-ink">
                  <AlertTriangle className="mt-px h-3 w-3 shrink-0" /> {w.refund_notice}
                </div>
              )}
            </div>
            {canEdit && w.refundable && w.refund_progress !== "processing" && (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-error hover:bg-error/10 hover:text-error max-sm:min-h-[44px]"
                onClick={() => onRefund(w)}
              >
                Refund purchase…
              </Button>
            )}
          </li>
        ))}
      </ul>
      <Pagination {...pagination} noun="workshop purchases" />
    </>
  );
}

/**
 * Permanent deletion, beside blocking. Nothing about the member is left
 * to restore, so the dialog offers the download first and asks for the email
 * typed out, as blocking does.
 */
function DeleteClientDialog({
  email,
  name,
  exporting,
  onDownload,
  onClose,
  onConfirm,
}: {
  email: string;
  name: string;
  exporting: boolean;
  onDownload: () => Promise<void>;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const matches = typed.trim().toLowerCase() === email.trim().toLowerCase();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Delete ${name} permanently?`}
      description="Everything this studio holds about them is deleted and cannot be restored. Payments, refunds and package sales stay in your accounts with their name removed. If they only want to stop booking, block them instead."
      dirty={false}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!matches || busy) return;
          setBusy(true);
          try {
            await onConfirm();
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border border-border bg-paper px-3 py-2 text-sm">
          <span className="text-muted">Answering a data request? Download their data first.</span>
          <Button type="button" variant="ghost" size="sm" onClick={onDownload} disabled={exporting || busy}>
            {exporting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            Download data
          </Button>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="confirm-delete-email">
            Type <span className="break-all text-ink">{email}</span> to confirm
          </Label>
          <Input
            id="confirm-delete-email"
            autoFocus
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={email}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={!matches || busy}
            className="bg-error text-white hover:bg-error/90"
          >
            {busy ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Deleting…
              </>
            ) : (
              <>
                <Trash2 className="h-4 w-4" /> Delete permanently
              </>
            )}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function BlockClientDialog({
  email,
  name,
  onClose,
  onConfirm,
}: {
  email: string;
  name: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const matches = typed.trim().toLowerCase() === email.trim().toLowerCase();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Block ${name}?`}
      description="The customer will be locked out of the booking app and hidden from the directory. Bookings, packages, and credit history are kept. An admin can unblock them later."
      dirty={false}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!matches || busy) return;
          setBusy(true);
          try {
            await onConfirm();
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="confirm-email">
            Type <span className="break-all text-ink">{email}</span> to confirm
          </Label>
          <Input
            id="confirm-email"
            autoFocus
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={email}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={!matches || busy}
            className="bg-error text-white hover:bg-error/90"
          >
            {busy ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Blocking…
              </>
            ) : (
              <>
                <ShieldOff className="h-4 w-4" /> Block customer
              </>
            )}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function AdjustmentDialog({
  pkg,
  onSubmit,
  onClose,
}: {
  pkg: ApiPackage;
  onSubmit: (delta: number, reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, run] = useBusy();
  const [delta, setDelta] = useState("");
  const [reason, setReason] = useState("");
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Manual adjustment — ${pkg.package_name}`}
      busy={busy}
      description="Use a signed integer (e.g. +3 or −1). Audit-logged with your name."
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(delta);
          if (!n || !reason.trim()) return;
          void run(() => onSubmit(n, reason.trim()));
        }}
      >
        <div className="text-sm text-muted">
          Current balance:{" "}
          <strong className="text-ink">{pkg.credits_or_sessions_remaining ?? 0}</strong>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="delta">Adjustment</Label>
          <Input
            id="delta"
            required
            type="number"
            min={-MAX_PACKAGE_BALANCE}
            max={MAX_PACKAGE_BALANCE}
            value={delta}
            onChange={(e) => setDelta(e.target.value)}
            placeholder="+1, -2, …"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="reason">Reason</Label>
          <Textarea
            id="reason"
            required
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Free text — required for the audit log."
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>Apply adjustment</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

const GENDER_LABEL: Record<"female" | "male" | "non_binary" | "prefer_not_to_say", string> = {
  female: "Female",
  male: "Male",
  non_binary: "Non-binary",
  prefer_not_to_say: "Prefer not to say",
};

function bookingTitle(b: Pick<ApiBooking, "kind" | "session_type" | "tier_name" | "title">): string {
  if (b.kind === "pt") return b.session_type === "2on1" ? "Private session (2-on-1)" : "Private session";
  if (b.kind === "workshop") return b.tier_name ? `${b.title ?? "Workshop"} · ${b.tier_name}` : (b.title ?? "Workshop");
  return b.title ?? "Class";
}

/**
 * How a booking ended, in the words the front desk uses; null for one still
 * booked, which being under Upcoming already says. Cancellations have a list of
 * their own.
 */
function bookingOutcome(b: ApiBooking, upcoming: boolean): { label: string; tone: "sage" | "error" | "neutral" } | null {
  if (b.check_in_state === "attended") return { label: "Attended", tone: "sage" };
  if (b.state === "no_show" || b.check_in_state === "no_show") return { label: "No-show", tone: "error" };
  if (upcoming) return null;
  // In the past, still confirmed and never checked in — nobody marked it.
  return { label: "Not checked in", tone: "neutral" };
}

function BookingRow({
  b,
  upcoming,
  onCancel,
}: {
  b: ApiBooking;
  upcoming: boolean;
  /** Offered only on an upcoming booking the backend says can be cancelled. */
  onCancel?: (b: ApiBooking) => void;
}) {
  const timezone = useStudioZone();
  const outcome = bookingOutcome(b, upcoming);
  const detail = [b.instructor, b.location, b.package_name ? `on ${b.package_name}` : null]
    .filter(Boolean)
    .join(" · ");
  return (
    // On a phone the outcome and Cancel drop under the title rather than
    // squeezing it to a few letters; from sm up they sit at the row's end.
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 @lg:flex-nowrap sm:px-5">
      <div className="flex min-w-0 flex-1 basis-full items-center gap-3 @lg:basis-auto">
        <div className="w-20 shrink-0 text-xs tabular-nums text-muted sm:w-28">
          {b.starts_at ? (
            <>
              <div className="font-medium text-ink">{formatDate(timezone, b.starts_at, "d MMM yyyy")}</div>
              <div>{atTime(timezone, b.starts_at, "EEE h:mma")}</div>
            </>
          ) : (
            "—"
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <div className="truncate text-sm font-medium text-ink">{bookingTitle(b)}</div>
            <SourceBadge source={b.source} />
          </div>
          {detail && (
            <div className="break-words text-xs text-muted @lg:truncate" title={detail}>
              {detail}
            </div>
          )}
        </div>
      </div>
      <div className="flex w-full items-center justify-end gap-2 @lg:w-auto @lg:shrink-0">
        {outcome && <Badge tone={outcome.tone}>{outcome.label}</Badge>}
        {onCancel && upcoming && b.cancel_preview && (
          <Button
            size="sm"
            variant="ghost"
            className="-mr-3 text-error hover:bg-error/10 hover:text-error max-sm:min-h-[44px]"
            aria-label={`Cancel booking: ${bookingWhat(timezone, b)}`}
            onClick={() => onCancel(b)}
          >
            Cancel booking…
          </Button>
        )}
      </div>
    </li>
  );
}

/** The ClassPass badge on a ClassPass booking; nothing on a direct one. */
function SourceBadge({ source }: { source: BookingSource }) {
  const label = sourceBadge(source);
  return label ? <Badge tone="accent">{label}</Badge> : null;
}

const atTime = (timezone: string, iso: string, pattern: string) =>
  formatDate(timezone, iso, pattern).replace(/(AM|PM)/, (m) => m.toLowerCase());

/**
 * A cancellation as the front desk is asked about it: what and when it
 * was, where the credit went, when it was cancelled and by whom — the member,
 * the named staff member, or Automatic. Nothing here can be checked in or
 * cancelled again.
 */
function CancelledRow({ b }: { b: ApiCancelledBooking }) {
  const timezone = useStudioZone();
  const request = b.booking_id === null;
  const title = request ? `${bookingTitle(b)} request` : bookingTitle(b);
  const detail = [b.instructor, b.location, b.package_name ? `on ${b.package_name}` : null]
    .filter(Boolean)
    .join(" · ");
  const cancelled = [
    b.cancelled_at ? `Cancelled ${atTime(timezone, b.cancelled_at, "d MMM, h:mma")}` : "Cancelled",
    `by ${b.who_line}`,
  ].join(" ");
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 @lg:flex-nowrap sm:px-5">
      <div className="flex min-w-0 flex-1 basis-full items-center gap-3 @lg:basis-auto">
        <div className="w-20 shrink-0 text-xs tabular-nums text-muted sm:w-28">
          {b.starts_at ? (
            <>
              <div className="font-medium text-ink">{formatDate(timezone, b.starts_at, "d MMM yyyy")}</div>
              <div>{atTime(timezone, b.starts_at, "EEE h:mma")}</div>
            </>
          ) : (
            // A request withdrawn or expired before it was ever scheduled.
            "Not scheduled"
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <div className="truncate text-sm font-medium text-ink">{title}</div>
            <SourceBadge source={b.source} />
          </div>
          <div className="break-words text-xs text-muted @lg:truncate" title={cancelled}>
            {cancelled}
          </div>
          {detail && (
            <div className="break-words text-xs text-muted @lg:truncate" title={detail}>
              {detail}
            </div>
          )}
        </div>
      </div>
      <div className="flex w-full items-center justify-end gap-2 @lg:w-auto @lg:shrink-0">
        <Badge tone={creditKept(b) ? "warning" : "neutral"}>{b.outcome_line}</Badge>
      </div>
    </li>
  );
}

/** "Vinyasa Flow on Tue 6 Oct, 7:00am" — the cancel dialog's line under its title. */
function bookingWhat(timezone: string, b: ApiBooking): string {
  const when = b.starts_at ? ` on ${atTime(timezone, b.starts_at, "EEE d MMM, h:mma")}` : "";
  return `${bookingTitle(b)}${when}`;
}

/**
 * What the member has booked and what became of it, one of three lists at a time,
 * matching the member's own: Upcoming in full; History, what was held (the
 * most recent the backend sends — the glance strip in the header counts
 * every one); Cancelled, every kind from the moment it is cancelled, newest
 * first, with who cancelled and where the credit went.
 */
function BookingsPanel({
  upcoming,
  past,
  cancelled,
  onCancel,
}: {
  upcoming: ApiBooking[];
  past: ApiBooking[];
  cancelled: ApiCancelledBooking[];
  /** Absent for a read-only viewer. */
  onCancel?: (b: ApiBooking) => void;
}) {
  const [show, setShow] = useState<"upcoming" | "history" | "cancelled">(
    upcoming.length > 0 || past.length === 0 ? "upcoming" : "history",
  );
  const list: (ApiBooking | ApiCancelledBooking)[] =
    show === "upcoming" ? upcoming : show === "history" ? past : cancelled;
  const { visible, pagination, top } = useSectionPaged(list, show);
  const empty = { upcoming: "Nothing booked.", history: "No past bookings.", cancelled: "No cancelled bookings." }[show];
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-border px-4 py-2.5 sm:px-5">
        <FilterChips
          label="Which bookings"
          value={show}
          onChange={setShow}
          options={[
            { value: "upcoming", label: `Upcoming (${upcoming.length})` },
            { value: "history", label: `History (${past.length})` },
            { value: "cancelled", label: `Cancelled (${cancelled.length})` },
          ]}
        />
        {show !== "upcoming" && <CutShort count={list.length} />}
      </div>
      {list.length === 0 ? (
        <EmptyLine>{empty}</EmptyLine>
      ) : (
        <ul className="divide-y divide-border">
          {visible.map((b) =>
            "outcome" in b ? (
              <CancelledRow key={b.booking_id ?? b.pt_request_id} b={b} />
            ) : (
              <BookingRow key={b.booking_id} b={b} upcoming={show === "upcoming"} onCancel={onCancel} />
            ),
          )}
        </ul>
      )}
      <Pagination {...pagination} noun="bookings" />
    </>
  );
}

/**
 * Money paid here, online or taken by the studio itself. Packages that carry no
 * payment — a gift, or one brought over from another system — show what was
 * paid on their own row above, so this list being empty is not "never paid".
 */
function PaymentsPanel({
  payments,
  wanted,
  onRefund,
}: {
  payments: ApiPayment[];
  wanted: string | null;
  /** Null for staff who may not refund. */
  onRefund: ((p: ApiPayment) => void) | null;
}) {
  const timezone = useStudioZone();
  const { visible, pagination, top } = useSectionPaged(
    withWantedFirst(payments, wanted, (p) => p.sale_refund?.purchase_id ?? null),
  );
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      {payments.length === 0 ? (
        <EmptyLine>No payments. Imported packages and gifts show what was paid under Packages.</EmptyLine>
      ) : (
        <>
          <CutShort count={payments.length} className="border-b border-border px-4 py-2.5 sm:px-5" />
          <ul className="divide-y divide-border">
            {visible.map((p) => {
              const s = paymentBadge(p);
              return (
                <li
                  key={p.id}
                  id={p.sale_refund ? `purchase-${p.sale_refund.purchase_id}` : undefined}
                  className={cn(
                    "flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 @lg:flex-nowrap sm:px-5",
                    isWantedPurchase(p.sale_refund?.purchase_id ?? null, wanted) && WANTED_ROW,
                  )}
                >
                  <div className="flex min-w-0 flex-1 basis-full items-center gap-3 @lg:basis-auto">
                    <div className="w-20 shrink-0 text-xs tabular-nums text-muted sm:w-28">
                      {formatDate(timezone, p.created_at, "d MMM yyyy")}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-ink" title={p.item_name}>
                        {p.item_name}
                      </div>
                      {p.refunded_at && (
                        <div className="text-xs text-muted">
                          Refunded {formatDate(timezone, p.refunded_at, "d MMM yyyy")}
                        </div>
                      )}
                      {!p.refunded_at && p.part_refunded_sgd && (
                        <div className="text-xs text-muted">S${p.part_refunded_sgd} went back to them</div>
                      )}
                    </div>
                  </div>
                  <div className="flex w-full flex-wrap items-center justify-end gap-x-3 gap-y-1 @lg:w-auto @lg:shrink-0">
                    <span className="text-sm font-medium tabular-nums text-ink">S${p.amount_sgd}</span>
                    <Badge tone={s.tone}>{s.label}</Badge>
                    {onRefund && p.sale_refund && (
                      <button
                        type="button"
                        onClick={() => onRefund(p)}
                        aria-label={`Refund ${p.item_name}`}
                        className="inline-flex min-h-8 items-center text-xs max-sm:min-h-[44px] text-error underline underline-offset-2 hover:text-ink"
                      >
                        Refund…
                      </button>
                    )}
                    {p.receipt_id ? (
                      <Link
                        href={`/admin/receipts/${p.receipt_id}`}
                        className="inline-flex min-h-8 items-center text-xs max-sm:min-h-[44px] text-muted underline underline-offset-2 hover:text-ink"
                      >
                        Receipt
                      </Link>
                    ) : (
                      // No Receipt yet (a part-paid sale): the provider's
                      // record of this one charge is all there is.
                      p.receipt_url && (
                        <a
                          href={p.receipt_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex min-h-8 items-center text-xs max-sm:min-h-[44px] text-muted underline underline-offset-2 hover:text-ink"
                        >
                          Card receipt
                        </a>
                      )
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <Pagination {...pagination} noun="payments" />
        </>
      )}
    </>
  );
}
