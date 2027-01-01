"use client";

/**
 * "Up next": the one booking the member walks into next — a class, a PT
 * session or a workshop, whichever starts first — as the ticket, with its QR
 * and (where the member may still cancel) its Cancel. Shown above the
 * schedule and at the top of "Your bookings".
 */
import { useEffect, useRef, useState } from "react";
import { useCachedResource } from "@/lib/resource-cache";
import { useHoldLoader } from "@/lib/loading-store";
import Link from "next/link";
import { ArrowRight, Loader2 } from "lucide-react";
import { useMemberSession } from "@/lib/member-auth";
import { toast } from "sonner";
import { Portal } from "@/components/ui/portal";
import { ContentLoading } from "@/components/ui/content-loading";
import {
  BTN_SECONDARY,
  CARD,
  SHEET_ACTIONS,
  SHEET_BACKDROP,
  SHEET_HANDLE,
  SHEET_PANEL,
  SHEET_TEXT,
  SHEET_TITLE,
} from "@/components/ui/styles";
import { NextTicketCard, classTicket, nextClass, type Ticket } from "@/components/account/next-class-card";
import { CancelBookingDialog, type CancelOutcome } from "@/components/account/cancel-booking-dialog";
import type { ApiBooking } from "@/components/account/class-bookings";
import type { ApiWorkshopBooking } from "@/components/account/workshop-bookings";
import { useApi } from "@/lib/api";
import { cn } from "@/lib/utils";
import { reportError } from "@/lib/report-error";
import { useBodyScrollLock } from "@/lib/use-body-scroll-lock";
import { useFocusTrap } from "@/lib/use-focus-trap";
import { useClientPackages } from "@/lib/use-client-packages";
import { useCancellationPolicy } from "@/lib/cancellation-policy";
import {
  canStillCancel,
  memberCanCancel,
  ptCancelPrompt,
  ptCancelResult,
} from "@/lib/cancellation-copy";
import { ptCancelFailure } from "@/lib/pt-cancel-failure";
import { makePtSessionsApi, type RawPtRequest } from "@/lib/pt-sessions";
import { mayCancelPt } from "@/lib/my-bookings";
import { settleOptional } from "@/lib/booking-sources";
import type { BookingKind } from "@/lib/booking-gaps";
import { MissingBookingsNote } from "@/components/account/missing-bookings-note";
import { useOnAttended } from "@/lib/use-attendance-watch";

/** The ticket, and what a Cancel on it acts on. */
type Next =
  | { ticket: Ticket; booking: ApiBooking }
  | { ticket: Ticket; pt: RawPtRequest }
  | { ticket: Ticket; workshop: ApiWorkshopBooking };

function ptTicket(r: RawPtRequest): Ticket {
  return {
    kind: "pt",
    name: `${r.session_type === "1on1" ? "1-on-1" : "2-on-1"} · ${r.class_name ?? "Private session"}`,
    starts_at: r.session!.starts_at,
    location: r.location_name ?? null,
    instructor: r.session!.instructor_name,
    qr_token: r.booking!.qr_token,
    bookingId: r.booking!.id ?? null,
    code: r.booking!.code,
    attended: r.booking!.check_in_state === "attended",
  };
}

function workshopTicket(w: ApiWorkshopBooking): Ticket {
  return {
    kind: "workshop",
    name: w.workshop_name,
    starts_at: w.starts_at!,
    location: w.location?.name ?? null,
    instructor: null,
    qr_token: null,
    bookingId: null,
    code: w.code,
    attended: w.check_in_state === "attended",
  };
}

/**
 * The soonest of the three that has not yet ended. A running one starts
 * earliest, so it leads — the member arriving late still has a QR to show.
 */
function nextUp(
  classes: { upcoming: ApiBooking[]; past: ApiBooking[] },
  pt: RawPtRequest[],
  workshops: ApiWorkshopBooking[],
  now: number,
): Next | null {
  const candidates: Next[] = [];
  const cls = nextClass(classes.upcoming, classes.past, now);
  if (cls) candidates.push({ ticket: classTicket(cls), booking: cls });
  for (const r of pt) {
    if (r.status === "scheduled" && r.session && r.booking && new Date(r.session.ends_at).getTime() > now) {
      candidates.push({ ticket: ptTicket(r), pt: r });
    }
  }
  // A workshop's `starts_at`/`ends_at` span its first day to its last, not a
  // day's session. Once it has begun it counts as running only for its first
  // day, so a workshop spread over weeks never holds the ticket over the
  // classes and sessions booked between its days.
  for (const w of workshops) {
    if (w.state === "cancelled" || !w.starts_at) continue;
    const start = new Date(w.starts_at).getTime();
    const end = Math.min(w.ends_at ? new Date(w.ends_at).getTime() : start, start + 24 * 60 * 60 * 1000);
    if (start > now || end > now) {
      candidates.push({ ticket: workshopTicket(w), workshop: w });
    }
  }
  candidates.sort((a, b) => a.ticket.starts_at.localeCompare(b.ticket.starts_at));
  return candidates[0] ?? null;
}

/** What Up next read: the ticket, and the booking kinds it could not check. */
type UpNext = { next: Next | null; missing: BookingKind[] };

/** Said beside a ticket drawn from only the bookings that loaded. */
const MAY_NOT_BE_NEXT = "Some of your bookings couldn't be checked, so this may not be your next one.";

/** The `my-bookings` key of what the ticket shows, so a list beside it can leave it out. */
function keyOf(next: Next): string {
  if ("booking" in next) return `class:${next.booking.booking_id}`;
  if ("pt" in next) return `pt:${next.pt.id}`;
  return `workshop:${next.workshop.id}`;
}

/**
 * The ticket for the member's next booking, with its QR (a workshop's has its
 * booking code instead) and (where the member
 * may still cancel) its Cancel — the one component both the schedule and
 * "Your bookings" show.
 *
 *  - `variant="schedule"`: above the class feed; nothing at all while it
 *    loads, when signed out, or with nothing booked.
 *  - `refreshKey`: bump it to re-read (the list beside it changed).
 *  - `onChanged`: a cancel from the ticket went through.
 */
export function ComingUp({
  variant = "account",
  refreshKey = 0,
  onChanged,
  onResolved,
}: {
  variant?: "account" | "schedule";
  refreshKey?: number;
  onChanged?: () => void;
  onResolved?: (key: string | null) => void;
} = {}) {
  const { isSignedIn } = useMemberSession();
  if (variant === "schedule" && !isSignedIn) return null;
  return <ComingUpTicket variant={variant} refreshKey={refreshKey} onChanged={onChanged} onResolved={onResolved} />;
}

function ComingUpTicket({
  variant,
  refreshKey,
  onChanged,
  onResolved,
}: {
  variant: "account" | "schedule";
  refreshKey: number;
  onChanged?: () => void;
  onResolved?: (key: string | null) => void;
}) {
  const api = useApi();
  const { session } = useMemberSession();
  const policy = useCancellationPolicy();
  const { refetch: refetchPackages } = useClientPackages();
  const [cancelClass, setCancelClass] = useState<ApiBooking | null>(null);
  const [cancelPt, setCancelPt] = useState<RawPtRequest | null>(null);

  // Drawn at once from the last visit and re-read behind it (`resource-cache.ts`).
  const read = useCachedResource<UpNext>(session ? `me:${session.userId}:coming-up` : null, async () => {
    try {
      // Only the upcoming class bookings are essential. A failed past, PT or
      // workshop read must not blank a confirmed class into "Nothing booked
      // yet" — and is named in `missing`, so the ticket never claims to be the
      // next booking when it could not check them all.
      const [upcoming, optional] = await Promise.all([
        api.get<{ bookings: ApiBooking[] }>("/me/bookings/upcoming"),
        settleOptional({
          past: { scope: "coming-up-past", read: api.get<{ bookings: ApiBooking[] }>("/me/bookings/past") },
          pt: { scope: "coming-up-pt", read: makePtSessionsApi(api).listRequests() },
          workshops: {
            scope: "coming-up-workshops",
            read: api.get<{ workshop_bookings: ApiWorkshopBooking[] }>("/me/workshop-bookings"),
          },
        }),
      ]);
      const past = optional.loaded.past as { bookings?: ApiBooking[] } | undefined;
      const pt = optional.loaded.pt as { pt_requests?: RawPtRequest[] } | undefined;
      const workshops = optional.loaded.workshops as { workshop_bookings?: ApiWorkshopBooking[] } | undefined;
      return {
        next: nextUp(
          { upcoming: upcoming.bookings ?? [], past: past?.bookings ?? [] },
          pt?.pt_requests ?? [],
          workshops?.workshop_bookings ?? [],
          Date.now(),
        ),
        missing: optional.missing,
      };
    } catch (err) {
      reportError(err, { scope: "coming-up" });
      throw err;
    }
  });
  const loading = read.loading;
  const next = read.data?.next ?? null;
  const missing = read.data?.missing ?? [];
  const reload = read.refresh;
  // A QR closed on Attended: the ticket says so without a reload.
  useOnAttended(() => void reload());

  // On the schedule the ticket sits above the class list with no placeholder:
  // the page waits for it under the spinner rather than be pushed down when it lands.
  useHoldLoader(variant === "schedule" && loading);

  // The list beside it changed: re-read in place.
  const firstRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey !== firstRefreshKey.current) void reload();
  }, [refreshKey, reload]);

  const resolvedKey = loading ? undefined : next ? keyOf(next) : null;
  useEffect(() => {
    if (resolvedKey !== undefined) onResolved?.(resolvedKey);
  }, [onResolved, resolvedKey]);

  async function onClassCancelled(outcome: CancelOutcome) {
    setCancelClass(null);
    const say = outcome.tone === "ok" ? toast.success : outcome.tone === "warn" ? toast.warning : toast.error;
    say(outcome.text);
    if (outcome.cancelled || outcome.stale) {
      await reload();
      onChanged?.();
    }
  }

  async function onPtDone(result: { tone: "ok" | "warn" | "error"; text: string }) {
    setCancelPt(null);
    const say = result.tone === "ok" ? toast.success : result.tone === "warn" ? toast.warning : toast.error;
    say(result.text);
    await reload();
    await refetchPackages();
    onChanged?.();
  }

  // Cancel is offered only where the server would take it: a class until it
  // starts or they check in; a PT session that is the member's to cancel, outside the
  // studio's window. A workshop is never self-cancelled — the studio arranges that.
  let onCancel: (() => void) | undefined;
  if (next && "booking" in next && memberCanCancel(next.booking)) {
    const b = next.booking;
    onCancel = () => setCancelClass(b);
  } else if (
    next &&
    "pt" in next &&
    mayCancelPt(next.pt) &&
    policy &&
    canStillCancel(next.ticket.starts_at, policy.pt_window_hours)
  ) {
    const r = next.pt;
    onCancel = () => setCancelPt(r);
  }

  const dialogs = (
    <>
      {cancelClass && (
        <CancelBookingDialog
          booking={cancelClass}
          policy={policy}
          onDone={onClassCancelled}
          onClose={() => setCancelClass(null)}
        />
      )}

      {cancelPt && (
        <CancelPtDialog
          request={cancelPt}
          prompt={ptCancelPrompt("scheduled", policy)}
          windowHours={policy?.pt_window_hours ?? null}
          onDone={onPtDone}
          onClose={() => setCancelPt(null)}
        />
      )}
    </>
  );

  // On the schedule the ticket is an extra: no placeholder, no empty state.
  if (variant === "schedule") {
    if (!next) return dialogs;
    return (
      <>
        <NextTicketCard ticket={next.ticket} onCancel={onCancel} />
        <MissingBookingsNote
          missing={missing}
          text={MAY_NOT_BE_NEXT}
          onRetry={reload}
          className="-mt-2 mb-4"
        />
        {dialogs}
      </>
    );
  }

  return (
    <section aria-labelledby="coming-up" className="mb-6">
      <h2 id="coming-up" className="mb-3 text-base font-bold text-ink">
        Up next
      </h2>

      {loading ? (
        <ContentLoading label="Loading what's coming up" className="min-h-32" />
      ) : !next && missing.length > 0 ? (
        // Never "Nothing booked yet." while a read failed: it would be a claim
        // about bookings that were not read.
        <MissingBookingsNote missing={missing} text="Couldn't load what's next." onRetry={reload} />
      ) : !next ? (
        <div className={cn(CARD, "flex items-center justify-between gap-3 p-4")}>
          <p className="text-sm text-muted">Nothing booked yet.</p>
          <Link
            href="/"
            className="inline-flex shrink-0 items-center gap-1 text-sm font-semibold text-accent-deep hover:text-accent"
          >
            Book a class
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      ) : (
        <>
          <NextTicketCard ticket={next.ticket} className="mb-0" onCancel={onCancel} />
          <MissingBookingsNote
            missing={missing}
            text={MAY_NOT_BE_NEXT}
            onRetry={reload}
            className="mt-3"
          />
        </>
      )}

      {dialogs}
    </section>
  );
}

/** "Cancel this session?" — the PT cancel, asked before it is sent. */
function CancelPtDialog({
  request,
  prompt,
  windowHours,
  onDone,
  onClose,
}: {
  request: RawPtRequest;
  prompt: string;
  windowHours: number | null;
  onDone: (result: { tone: "ok" | "warn" | "error"; text: string }) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [cancelling, setCancelling] = useState(false);
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  useBodyScrollLock(true);

  async function confirm() {
    setCancelling(true);
    try {
      const res = await makePtSessionsApi(api).cancelRequest(request.id);
      onDone(ptCancelResult(res.refundOutcome, res.refundedSessions));
    } catch (err) {
      onDone({ tone: "error", text: ptCancelFailure(err, windowHours) });
    }
  }

  return (
    <Portal>
      <div className={SHEET_BACKDROP} onClick={() => !cancelling && onClose()}>
        <div
          ref={trapRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="cancel-pt-title"
          tabIndex={-1}
          className={SHEET_PANEL}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.key === "Escape" && !cancelling && onClose()}
        >
          <span aria-hidden className={SHEET_HANDLE} />
          <h3 id="cancel-pt-title" className={SHEET_TITLE}>
            Cancel this session?
          </h3>
          <p className={SHEET_TEXT}>{prompt}</p>
          <div className={SHEET_ACTIONS}>
            <button type="button" onClick={onClose} disabled={cancelling} className={BTN_SECONDARY}>
              Keep session
            </button>
            <button
              type="button"
              onClick={confirm}
              disabled={cancelling}
              className="inline-flex min-h-[48px] items-center justify-center gap-1.5 rounded-full bg-error px-4 text-sm font-semibold text-inverse hover:bg-error/90 transition-colors disabled:opacity-70 disabled:cursor-wait"
            >
              {cancelling && <Loader2 className="h-4 w-4 animate-spin" />}
              {cancelling ? "Cancelling…" : "Confirm cancellation"}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
