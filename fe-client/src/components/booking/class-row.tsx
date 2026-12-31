"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarX, Check, MapPin, Loader2, Lock, Ticket, X } from "lucide-react";
import { cn, formatSgd } from "@/lib/utils";
import { Avatar } from "@/components/ui/avatar";
import { Select } from "@/components/ui/select";
import { Portal } from "@/components/ui/portal";
import { ApiError, apiErrorCode as errCode, useApi } from "@/lib/api";
import { notAcceptedCopy, notCoveredCopy, paymentDisputedCopy, planRunsOutCopy, refundInProgressCopy } from "@/lib/booking-copy";
import { RESTRICTED_HINT } from "@/lib/package-rule";
import { bookSignInPath } from "@/lib/book-return";
import { ERROR_CODES } from "@/lib/error-codes";
import { useFocusTrap } from "@/lib/use-focus-trap";
import { useBodyScrollLock } from "@/lib/use-body-scroll-lock";
import { type ApiClassCard, type ClassEntitlements } from "@/lib/classes";
import { clashButton, clashFromBody, clashNote, clashRefusal, type ApiClash } from "@/lib/clash";
import { bookingBanRefusal } from "@/lib/booking-ban";
import { refusalSentence } from "@/lib/refusal-sentence";
import { credits, planCoverage } from "@/lib/package-picker";
import {
  BOOK_FILL,
  BTN_PRIMARY,
  BTN_SECONDARY,
  SHEET_ACTIONS,
  SHEET_BACKDROP,
  SHEET_HANDLE,
  SHEET_PANEL,
  SHEET_TEXT,
  SHEET_TITLE,
} from "@/components/ui/styles";
import {
  classAction,
  freeSeatNote,
  joinedToast,
  joinWaitlist,
  leaveWaitlist,
  waitlistRefusal,
  type WaitlistPlace,
} from "@/lib/waitlist";
import { toast } from "sonner";
import { LeaveWaitlistDialog } from "@/components/booking/leave-waitlist-dialog";
import { ConfirmBookingSheet } from "@/components/booking/confirm-booking-sheet";
import { packagesHref } from "@/lib/entities";
import { ClassDetailOverlay } from "@/components/booking/class-detail-overlay";
import { BookedCelebration } from "@/components/booking/booked-celebration";
import { CancelBookingDialog, type CancelOutcome } from "@/components/account/cancel-booking-dialog";
import type { ApiBooking } from "@/components/account/class-bookings";
import {
  canCancelClass,
  CHECKED_IN_CANCEL_LINE,
  CLASSPASS_CANCEL_LINE,
  memberCanCancel,
} from "@/lib/cancellation-copy";
import { useCancellationPolicy } from "@/lib/cancellation-policy";
import { formatClassTime, formatDate } from "@/lib/studio-time";
import { useStudioZone } from "@/components/brand/brand-provider";

/** `POST /me/bookings/class`: the booking, and the package that paid for it. */
interface BookClassResponse {
  booking_id: string;
  qr_token: string;
  code: string;
  paid_with: { client_package_id: string; name: string; kind: string };
}

export function ClassRow({
  cls,
  showLocation,
  canBook,
  canBookLoaded,
  isSignedIn,
  entitlements,
  onStale,
  autoBook = false,
  onAutoBooked,
}: {
  cls: ApiClassCard;
  showLocation: boolean;
  canBook: boolean;
  canBookLoaded: boolean;
  isSignedIn: boolean;
  entitlements: ClassEntitlements | null;
  /** Re-read the feed: the row's state turned out to be out of date. */
  onStale?: () => void;
  /**
   * Book this class as soon as the member's packages are known, as if Book Now
   * had been tapped: the schedule was opened to book it (`lib/book-return.ts`).
   */
  autoBook?: boolean;
  /** The automatic Book Now has been taken. */
  onAutoBooked?: () => void;
}) {
  const tz = useStudioZone();
  const router = useRouter();
  const api = useApi();
  const [showNoPackage, setShowNoPackage] = useState(false);
  // `title` is set by a waitlist refusal; unset reads "Couldn't book".
  const [bookError, setBookError] = useState<{ msg: string; title?: string } | null>(null);
  const [booked, setBooked] = useState(cls.is_booked ?? false);
  const [hasSeats, setHasSeats] = useState(cls.has_seats);
  // The member's own booking this class overlaps: from the card, or learnt
  // from a refused booking or join.
  const [clash, setClash] = useState<ApiClash | null>(cls.clash ?? null);
  const [booking, setBooking] = useState(false);
  // The confirmation open: the Book sheet, where the member picks what pays.
  const [confirmBook, setConfirmBook] = useState(false);
  // The booking just made, celebrated with a way into the member's calendar.
  const [celebrate, setCelebrate] = useState<{ bookingId: string; paidWith: string | null } | null>(null);
  // The class detail overlay, opened by a tap anywhere on the row.
  const [showDetail, setShowDetail] = useState(false);
  // The class's Package rule takes none of the member's packages — learnt from
  // the detail or a refused join; the list states only that a rule exists.
  const [notAccepted, setNotAccepted] = useState(false);
  const [myEntry, setMyEntry] = useState<WaitlistPlace | null>(cls.waitlist.my_entry);
  const [waitlistOpen, setWaitlistOpen] = useState(cls.waitlist.open);
  const [joining, setJoining] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // A tap on "Booked" arms it as "Cancel?"; a second tap opens the cancel dialog.
  const [cancelArmed, setCancelArmed] = useState(false);
  const [findingBooking, setFindingBooking] = useState(false);
  const [cancelTarget, setCancelTarget] = useState<ApiBooking | null>(null);
  // An armed "Cancel?" nobody follows up on goes back to "Booked".
  useEffect(() => {
    if (!cancelArmed) return;
    const t = setTimeout(() => setCancelArmed(false), 4000);
    return () => clearTimeout(t);
  }, [cancelArmed]);
  // A re-read feed hands the row a new card: take what the server now says,
  // rather than what this row last believed.
  const [seenCls, setSeenCls] = useState(cls);
  if (cls !== seenCls) {
    setSeenCls(cls);
    setBooked(cls.is_booked ?? false);
    setHasSeats(cls.has_seats);
    setClash(cls.clash ?? null);
    setMyEntry(cls.waitlist.my_entry);
    setWaitlistOpen(cls.waitlist.open);
  }
  const noPackageTrapRef = useFocusTrap<HTMLDivElement>(showNoPackage);
  const bookErrorTrapRef = useFocusTrap<HTMLDivElement>(Boolean(bookError));
  useBodyScrollLock(showNoPackage || Boolean(bookError));
  const locationName = cls.location?.name ?? null;

  // The member's Unlimited Plans cover other studios, and none this one (§2).
  // Shown rather than hidden, and quietly — this state repeats on every class at
  // the other studio, and at that density a louder offer reads as an ad break.
  // `planCoverage` is a commented mirror of `covers()` in
  // be/src/services/packages/selection.ts; the server refusal stays the enforcement.
  const coverage = planCoverage(entitlements?.unlimited_plans, cls.location?.id ?? null);
  const planLocationName = coverage.planLocationName;
  const notCovered = !booked && coverage.notCovered;
  // Credits can still pay where no plan does: the Default payer uses them, so
  // the row keeps its Book button and only locks when nothing else can pay.
  const hasCredits = !!entitlements?.has_active_bundle_credits;
  const lockedOut = notCovered && !hasCredits;
  // The upsell: the Add-On on a plan homed elsewhere, at the rate the server states.
  const addOn =
    notCovered && coverage.addOnPlanId && cls.location && entitlements && Number(entitlements.cross_location_rate_sgd) > 0
      ? {
          href: `/checkout?add_on=${coverage.addOnPlanId}`,
          label: `Add ${cls.location.name} for ${formatSgd(entitlements.cross_location_rate_sgd)}/month`,
        }
      : null;

  /** A tap on Book, on the row or the detail: the checks that need no server, then the confirmation. */
  const requestBook = (e?: React.MouseEvent) => {
    // The row's own button sits over the row's detail button: it books, and
    // does not also open the detail.
    e?.preventDefault();
    e?.stopPropagation();
    if (!isSignedIn) {
      // Back to this class's Book sheet once signed in, not to the schedule
      // with the class to find again (§3.1).
      router.push(bookSignInPath(cls.id));
      return;
    }
    if (canBookLoaded && !canBook) {
      setShowNoPackage(true);
      return;
    }
    if (booking || booked) return;
    setConfirmBook(true);
  };

  // The Book Now the member tapped before signing in, taken now — once their
  // packages are known, so it opens the Book sheet or the "You need a
  // package" popup exactly as the tap would have.
  useEffect(() => {
    if (!autoBook || !isSignedIn || !canBookLoaded) return;
    onAutoBooked?.();
    requestBook();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the row can answer the tap
  }, [autoBook, isSignedIn, canBookLoaded]);

  /**
   * The studio took the class off the schedule since it was read. A toast, not
   * the row's own dialog: the re-read takes this row away, and its dialogs with it.
   */
  const classGone = useCallback(() => {
    setConfirmBook(false);
    toast.error("This class is no longer available.");
    onStale?.();
  }, [onStale]);

  /** Book, paid by the package the member picked on the sheet. */
  const handleBook = async (clientPackageId: string, choices: number) => {
    if (booking || booked) return;
    setBooking(true);
    try {
      const res = await api.post<BookClassResponse>("/me/bookings/class", {
        class_id: cls.id,
        client_package_id: clientPackageId,
      });
      setBookError(null);
      setBooked(true);
      // Booking spends the place in line.
      setMyEntry(null);
      setCelebrate({
        bookingId: res.booking_id,
        // Worth saying only when there was a choice to make.
        paidWith: choices > 1 ? (res.paid_with?.name ?? null) : null,
      });
      // The classes this one overlaps now clash: the feed says which.
      onStale?.();
    } catch (err) {
      const code = errCode(err);
      if (code === ERROR_CODES.insufficient_credits) {
        setBookError(null);
        setShowNoPackage(true);
      } else if (code === ERROR_CODES.already_booked) {
        setBookError(null);
        setBooked(true);
      } else if (code === ERROR_CODES.class_full) {
        setHasSeats(false);
        // The refusal says whether the line is open, so the row can offer it.
        const open =
          err instanceof ApiError && err.body && typeof err.body === "object"
            ? (err.body as { waitlist_open?: unknown }).waitlist_open === true
            : false;
        setWaitlistOpen(open);
        setBookError({
          msg: open ? "This class just filled up. You can join the waitlist instead." : "This class just filled up.",
        });
      } else if (code === ERROR_CODES.time_clash) {
        // Booked into something else at this time since the schedule was read.
        const found = clashFromBody(err instanceof ApiError ? err.body : null);
        if (found) setClash(found);
        setBookError({ title: "Time clash", msg: clashRefusal(found, tz) });
      } else if (code === ERROR_CODES.booking_banned) {
        setBookError({ msg: bookingBanRefusal(err instanceof ApiError ? err.body : null, tz) });
      } else if (code === ERROR_CODES.class_already_started) {
        setBookError({ msg: "This class has already started." });
      } else if (code === ERROR_CODES.class_not_found) {
        classGone();
      } else if (code === ERROR_CODES.location_not_covered) {
        // The picked package is for another studio. The sheet greys such a
        // package before the click; what lands here is a package list read
        // too early or too late.
        setBookError({ msg: notCoveredCopy(planLocationName) });
      } else if (code === ERROR_CODES.plan_expires_before_class) {
        // Not a coverage problem: the package covers this studio, it just runs
        // out first. The Cross-Location Add-On sells Locations, not time, so it
        // is the wrong remedy here; another package can be picked instead.
        setBookError({ msg: planRunsOutCopy() });
      } else if (code === ERROR_CODES.not_accepted) {
        // The class's Package rule does not take the picked package. The sheet
        // greys such a package before the click; what lands here is a rule
        // changed since the sheet read it. Another package may still be taken,
        // so the row keeps its Book button.
        setBookError({ msg: notAcceptedCopy() });
      } else if (code === ERROR_CODES.package_refund_in_progress) {
        // Staff pressed Refund since the sheet read it.
        setBookError({ msg: refundInProgressCopy() });
      } else if (code === ERROR_CODES.package_payment_disputed) {
        // Their bank opened a dispute since the sheet read it.
        setBookError({ msg: paymentDisputedCopy() });
      } else if (code === ERROR_CODES.client_package_not_found) {
        // The picked package ended or was used up since the sheet read it.
        setBookError({ msg: "That package can't pay for this class any more. Open the class again to pick another." });
      } else {
        // A limit the member has met, for one: the server says which and what to do.
        setBookError({ msg: refusalSentence(err) ?? "Couldn't book this class. Please try again." });
      }
    } finally {
      setBooking(false);
      setConfirmBook(false);
    }
  };

  /** A refused join or leave, told the way §9 words it; an unknown code gets the generic dialog. */
  const handleWaitlistRefusal = (err: unknown, title: string) => {
    const body = err instanceof ApiError ? err.body : null;
    if (errCode(err) === ERROR_CODES.time_clash) {
      const found = clashFromBody(body);
      if (found) setClash(found);
      setBookError({ title: "Time clash", msg: clashRefusal(found, tz) });
      return;
    }
    if (errCode(err) === ERROR_CODES.booking_banned) {
      setBookError({ title, msg: bookingBanRefusal(body, tz) });
      return;
    }
    if (errCode(err) === ERROR_CODES.class_not_found) {
      classGone();
      return;
    }
    const out = waitlistRefusal(errCode(err), body, planLocationName);
    if (!out) {
      setBookError({ title, msg: refusalSentence(err) ?? "Something went wrong. Please try again." });
    } else if (out.kind === "no_package") {
      setShowNoPackage(true);
    } else if (out.kind === "refresh") {
      onStale?.();
    } else {
      if (out.closed) setWaitlistOpen(false);
      if (out.notAccepted) setNotAccepted(true);
      if (out.refresh) onStale?.();
      setBookError({ title, msg: out.msg });
    }
  };

  const handleJoinClick = async (e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    if (!isSignedIn) {
      router.push(`/login?next=${encodeURIComponent("/")}`);
      return;
    }
    if (canBookLoaded && !canBook) {
      setShowNoPackage(true);
      return;
    }
    if (joining || myEntry) return;
    setJoining(true);
    try {
      const res = await joinWaitlist(api, cls.id);
      setBookError(null);
      setMyEntry({ id: res.entry_id, position: res.position });
      toast.success(joinedToast(res.position));
    } catch (err) {
      handleWaitlistRefusal(err, "Couldn't join the waitlist");
    } finally {
      setJoining(false);
    }
  };

  const handleLeave = async () => {
    if (!myEntry || leaving) return;
    setLeaving(true);
    try {
      await leaveWaitlist(api, myEntry.id);
      setMyEntry(null);
      toast.success("Left the waitlist.");
      // Whether the line is still open (and so whether the row reads "Join
      // waitlist" or "Full") is the server's to say.
      onStale?.();
    } catch (err) {
      handleWaitlistRefusal(err, "Couldn't leave the waitlist");
    } finally {
      setLeaving(false);
      setConfirmLeave(false);
    }
  };

  /**
   * The second tap on "Cancel?". The class card carries no booking id, so the
   * member's own confirmed booking for it is looked up, then the one class
   * cancel dialog asks — the same one My Classes and the overview use.
   */
  const openCancel = async () => {
    if (findingBooking) return;
    setFindingBooking(true);
    try {
      const res = await api.get<{ bookings: ApiBooking[] }>("/me/bookings/upcoming");
      const mine = (res.bookings ?? []).find((b) => b.class_id === cls.id && b.state === "confirmed");
      if (mine && memberCanCancel(mine)) {
        setCancelTarget(mine);
      } else if (mine?.check_in_state === "attended") {
        toast.error(CHECKED_IN_CANCEL_LINE);
      } else if (mine?.source === "classpass") {
        toast.error(CLASSPASS_CANCEL_LINE);
      } else {
        // Already gone — cancelled elsewhere, or the class has started.
        toast.error("This booking can no longer be cancelled here.");
        onStale?.();
      }
    } catch {
      toast.error("Couldn't load this booking. Please try again.");
    } finally {
      setFindingBooking(false);
      setCancelArmed(false);
    }
  };

  const onCancelled = (outcome: CancelOutcome) => {
    setCancelTarget(null);
    const say = outcome.tone === "ok" ? toast.success : outcome.tone === "warn" ? toast.warning : toast.error;
    say(outcome.text);
    if (outcome.cancelled) {
      setBooked(false);
      // The seat given up is free again.
      setHasSeats(true);
    }
    if (outcome.cancelled || outcome.stale) onStale?.();
  };

  const action = classAction({
    booked,
    myEntry,
    hasSeats,
    waitlistOpen,
    notCovered: lockedOut,
    notAccepted,
    clash: !!clash,
  });
  // Dimmed only when there is nothing to do here; a full class with a line to
  // join, or the member's own place in it, stays at full strength.
  const dim = action === "full" || action === "not_covered" || action === "not_accepted" || action === "clash";

  // The time moves into the text block on a phone, so the name, its meta and
  // a compact action all fit on one row at 320px without truncating the name.
  const shape =
    "inline-flex min-h-[40px] items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-4 text-sm font-semibold";
  const cta =
    action === "booked" ? (
      // Cancellable until the class starts: one tap arms it, the next asks.
      canCancelClass(cls.starts_at) ? (
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (cancelArmed) void openCancel();
            else setCancelArmed(true);
          }}
          onBlur={() => !findingBooking && setCancelArmed(false)}
          disabled={findingBooking}
          aria-label={cancelArmed ? `Cancel your booking for ${cls.class_type.name}` : "Booked — tap to cancel"}
          className={cn(
            shape,
            "transition-colors disabled:cursor-wait",
            cancelArmed || findingBooking
              ? "bg-error text-inverse hover:bg-error/90"
              : "bg-sage/15 text-sage hover:bg-sage/25",
          )}
        >
          {findingBooking ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : cancelArmed ? (
            <X className="h-4 w-4" aria-hidden />
          ) : (
            <Check className="h-4 w-4" aria-hidden />
          )}
          {cancelArmed || findingBooking ? "Cancel?" : "Booked"}
        </button>
      ) : (
        <span className={cn(shape, "bg-sage/15 text-sage")}>
          <Check className="h-4 w-4" aria-hidden />
          Booked
        </span>
      )
    ) : action === "waitlisted" && myEntry ? (
      <span className="inline-flex items-center gap-1">
        <span className={cn(shape, "bg-warning/15 text-ink")}>On waitlist · #{myEntry.position}</span>
        <button
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setConfirmLeave(true);
          }}
          disabled={leaving}
          className="min-h-[40px] px-2 text-xs font-semibold text-error underline underline-offset-2 hover:text-error/80 transition-colors disabled:cursor-wait"
        >
          Leave
        </button>
      </span>
    ) : action === "join_waitlist" ? (
      <button
        onClick={handleJoinClick}
        disabled={joining}
        className={cn(
          shape,
          "border border-warning bg-warning/10 text-ink hover:bg-warning/20 transition-colors disabled:opacity-70 disabled:cursor-wait",
        )}
      >
        {joining && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {joining ? "Joining…" : "Join waitlist"}
      </button>
    ) : action === "clash" && clash ? (
      // Not a dead end: it opens the detail, which says what it clashes with.
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setShowDetail(true);
        }}
        aria-label={`Clashes with ${clash.title}, which you're booked into`}
        className={cn(shape, "bg-ink/5 text-muted hover:bg-ink/10 transition-colors")}
      >
        <CalendarX className="h-3.5 w-3.5" aria-hidden />
        {clashButton(clash, tz)}
      </button>
    ) : action === "full" ? (
      <span className={cn(shape, "bg-ink/5 text-muted")}>Full</span>
    ) : action === "not_covered" ? (
      <span className={cn(shape, "bg-ink/5 text-muted")}>
        <Lock className="h-3.5 w-3.5" aria-hidden />
        Not in plan
      </span>
    ) : action === "not_accepted" ? (
      <span className={cn(shape, "bg-ink/5 text-muted")}>
        <Lock className="h-3.5 w-3.5" aria-hidden />
        Not accepted
      </span>
    ) : (
      <button
        onClick={(e) => requestBook(e)}
        disabled={booking}
        className={cn(shape, BOOK_FILL)}
      >
        {booking && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {booking ? "Booking…" : "Book Now"}
      </button>
    );
  const timeRange = `${formatClassTime(tz, cls.starts_at)} – ${formatClassTime(tz, cls.ends_at)}`;

  return (
    <div className="relative px-4 py-3.5 first:rounded-t-2xl last:rounded-b-2xl md:px-5 md:py-4">
      {/* The whole row opens the class detail: one button stretched under it,
          since a button cannot hold the row's own. The row's contents let taps
          through to it; its action (and the plan nudge) sit above and take
          their own. */}
      <button
        type="button"
        onClick={() => setShowDetail(true)}
        aria-label={`Details: ${cls.class_type.name}, ${formatDate(tz, cls.starts_at)} ${timeRange}`}
        className="absolute inset-0 h-full w-full cursor-pointer rounded-[inherit] hover:bg-ink/[0.025] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent transition-colors"
      />
      {/* Dim the row only — not the plan nudge below, which is the way
          through, nor a dialog opened from this row. A full class with a line
          to join, or the member's own place in it, stays at full strength. */}
      <div className={cn("pointer-events-none relative flex items-center gap-3 md:gap-5", dim && "opacity-60")}>
        {/* Time — its own column once there is room */}
        <div className="hidden sm:block w-[76px] shrink-0 tabular-nums">
          <div className="text-[15px] font-bold tracking-tight text-ink">
            {formatClassTime(tz, cls.starts_at)}
          </div>
          <div className="text-xs text-muted">{formatClassTime(tz, cls.ends_at)}</div>
          {/* Until the cost has a column of its own. */}
          <div className="md:hidden mt-0.5 text-xs text-muted">{credits(cls.credit_cost)}</div>
        </div>

        {/* The class and who teaches it. From `md` up the location and the
            cost leave this block for columns of their own, so they line up
            down the day however long a name runs. */}
        <div className="min-w-0 flex-1">
          <p className="sm:hidden text-xs font-semibold text-ink/70 tabular-nums">
            {timeRange}
            <span className="font-normal text-muted"> · {credits(cls.credit_cost)}</span>
          </p>
          <h3 className="font-semibold text-ink leading-snug break-words">
            {cls.class_type.name}
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            <span className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
              <Avatar
                name={cls.instructor.name}
                photoUrl={cls.instructor.photo_url}
                photoOnly
                className="h-5 w-5 bg-ink/[0.08]"
              />
              <span className="truncate">{cls.instructor.name}</span>
            </span>
            {showLocation && locationName && (
              <span className="md:hidden inline-flex items-center gap-1 min-w-0 max-w-full">
                <MapPin className="h-3.5 w-3.5 shrink-0 text-ink/30" aria-hidden />
                <span className="truncate">{locationName}</span>
              </span>
            )}
            {/* The class takes only some packages; which ones is in the detail. */}
            {cls.restricted && (
              <span className="inline-flex items-center gap-1 font-medium text-ink/70">
                <Ticket className="h-3.5 w-3.5 shrink-0 text-ink/30" aria-hidden />
                {RESTRICTED_HINT}
              </span>
            )}
          </div>
        </div>

        {showLocation && (
          <div className="hidden md:flex w-36 shrink-0 items-center gap-1.5 text-sm text-muted">
            {locationName && (
              <>
                <MapPin className="h-4 w-4 shrink-0 text-ink/30" aria-hidden />
                <span className="truncate">{locationName}</span>
              </>
            )}
          </div>
        )}
        <div className="hidden md:block w-20 shrink-0 text-sm tabular-nums">
          <div className="text-muted">{credits(cls.credit_cost)}</div>
        </div>

        {/* Below `sm` the cost rides the time line above the name, the same
            width on every row, rather than trailing the instructor's name,
            where it landed at a different place on every row. */}
        <div className="flex shrink-0 justify-end md:min-w-32">
          <div className="pointer-events-auto">{cta}</div>
        </div>
      </div>

      {/* The one offer on a class no plan covers: the Add-On. Credits, where
          the member holds them, pay through the Book button as usual. */}
      {notCovered && (planLocationName || addOn) && (
        <div className="relative mt-2.5 rounded-lg bg-ink/[0.03] px-3 py-2 text-xs text-muted">
          {planLocationName && (
            <>
              Your plan covers <span className="font-medium text-ink">{planLocationName}</span> only.
            </>
          )}
          {planLocationName && addOn && <span aria-hidden className="text-ink/20"> · </span>}
          {addOn && (
            <Link
              href={addOn.href}
              className="underline underline-offset-2 hover:text-ink transition-colors"
            >
              {addOn.label}
            </Link>
          )}
        </div>
      )}

      {/* In line while a spot is free: the button offers the spot, and this keeps the place and the way out of it. */}
      {myEntry && hasSeats && !booked && (
        <div className="relative mt-2.5 rounded-lg bg-warning/10 px-3 py-2 text-xs text-ink">
          {freeSeatNote(myEntry.position)}{" "}
          <button
            type="button"
            onClick={() => setConfirmLeave(true)}
            disabled={leaving}
            className="font-semibold underline underline-offset-2 disabled:cursor-wait"
          >
            Leave waitlist
          </button>
        </div>
      )}

      {/* What the clash is with, and the way through: the other booking. */}
      {action === "clash" && clash && (
        <div className="relative mt-2.5 rounded-lg bg-ink/[0.03] px-3 py-2 text-xs text-muted">
          {clashNote(clash, tz)}{" "}
          <Link href="/account/bookings?type=class" className="underline underline-offset-2 hover:text-ink transition-colors">
            My bookings
          </Link>
        </div>
      )}

      {showDetail && (
        <ClassDetailOverlay
          cls={cls}
          isSignedIn={isSignedIn}
          action={action}
          clash={clash}
          hasSeats={hasSeats}
          waitlistOpen={waitlistOpen}
          myEntry={myEntry}
          joining={joining}
          // The overlay closes first: the Book sheet, the waitlist toast and a
          // refusal's dialog each trap focus of their own.
          onBook={() => {
            setShowDetail(false);
            requestBook();
          }}
          onJoinWaitlist={() => {
            setShowDetail(false);
            void handleJoinClick();
          }}
          onNoneAccepted={() => setNotAccepted(true)}
          onClose={() => setShowDetail(false)}
        />
      )}

      {confirmBook && (
        <ConfirmBookingSheet
          cls={cls}
          booking={booking}
          addOnRateSgd={entitlements?.cross_location_rate_sgd ?? null}
          onConfirm={handleBook}
          onGone={classGone}
          onClose={() => setConfirmBook(false)}
        />
      )}

      {celebrate && (
        <BookedCelebration
          cls={cls}
          bookingId={celebrate.bookingId}
          paidWith={celebrate.paidWith}
          onClose={() => setCelebrate(null)}
        />
      )}

      {cancelTarget && (
        <ClassRowCancelDialog
          booking={cancelTarget}
          onDone={onCancelled}
          onClose={() => setCancelTarget(null)}
        />
      )}

      {confirmLeave && myEntry && (
        <LeaveWaitlistDialog
          classTitle={cls.class_type.name}
          startsAt={cls.starts_at}
          position={myEntry.position}
          leaving={leaving}
          onConfirm={handleLeave}
          onClose={() => setConfirmLeave(false)}
        />
      )}

      {showNoPackage && (
        <Portal>
        <div className={SHEET_BACKDROP} onClick={() => setShowNoPackage(false)}>
          <div ref={noPackageTrapRef} role="dialog" aria-modal="true" aria-labelledby={`no-package-${cls.id}`} tabIndex={-1} className={SHEET_PANEL} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Escape" && setShowNoPackage(false)}>
            <span aria-hidden className={SHEET_HANDLE} />
            {/* fe-client-features §3.1: the words a member who holds nothing, or
                has run out, is shown — never "out of credits" to someone who
                never had any. */}
            <h3 id={`no-package-${cls.id}`} className={SHEET_TITLE}>You need a package to book this class</h3>
            <p className={SHEET_TEXT}>Nothing you hold can pay for it. Pick a package, then come back and book.</p>
            <div className={SHEET_ACTIONS}>
              <button onClick={() => setShowNoPackage(false)} className={BTN_SECONDARY}>Not now</button>
              <Link href={packagesHref(cls.entity)} className={BTN_PRIMARY}>Buy a Package</Link>
            </div>
          </div>
        </div>
        </Portal>
      )}

      {bookError && (
        <Portal>
        <div className={SHEET_BACKDROP} onClick={() => setBookError(null)}>
          <div ref={bookErrorTrapRef} role="dialog" aria-modal="true" aria-labelledby={`book-error-${cls.id}`} tabIndex={-1} className={SHEET_PANEL} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Escape" && setBookError(null)}>
            <span aria-hidden className={SHEET_HANDLE} />
            {/* A waitlist refusal names itself; unset reads "Couldn't book". */}
            <h3 id={`book-error-${cls.id}`} className={SHEET_TITLE}>{bookError.title ?? "Couldn't book"}</h3>
            <p className={SHEET_TEXT}>{bookError.msg}</p>
            <div className={SHEET_ACTIONS}>
              <button onClick={() => setBookError(null)} className={BTN_SECONDARY}>
                OK
              </button>
            </div>
          </div>
        </div>
        </Portal>
      )}
    </div>
  );
}

type FilterSelectProps = {
  /** What the filter narrows by, for screen readers — the placeholder is the visible label. */
  label?: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  placeholder: string;
};

export function FilterSelect({ label, value, onChange, options, placeholder }: FilterSelectProps) {
  return (
    <Select
      ariaLabel={label ?? placeholder}
      value={value}
      onChange={onChange}
      options={[{ value: "", label: placeholder }, ...options]}
      className="min-w-0 flex-1 sm:max-w-[240px]"
      triggerClassName={value ? "border-accent/40 font-medium" : undefined}
    />
  );
}

/**
 * The class cancel dialog, reading the studio's policy only once it opens: a
 * schedule renders a row per class, and each row reading it up front would
 * send one policy request per class.
 */
function ClassRowCancelDialog({
  booking,
  onDone,
  onClose,
}: {
  booking: ApiBooking;
  onDone: (outcome: CancelOutcome) => void;
  onClose: () => void;
}) {
  const policy = useCancellationPolicy();
  return <CancelBookingDialog booking={booking} policy={policy} onDone={onDone} onClose={onClose} />;
}
