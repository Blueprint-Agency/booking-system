"use client";

/**
 * One card for every booking a member holds — a class, a PT session or
 * request, a workshop, a corporate request — so "Your bookings" reads as one
 * list: the date stub, its name with a status tag, the time, then the details on
 * one quiet line, and the QR and the actions where they apply. The packages in
 * My packages read the same way.
 */
import { useState } from "react";
import Link from "next/link";
import { ChevronRight, MessageCircle, X } from "lucide-react";
import { QrBadge, type WatchedBooking } from "@/components/account/qr-badge";
import { DateStub } from "@/components/account/date-stub";
import type { ApiBooking } from "@/components/account/class-bookings";
import type { ApiWorkshopBooking } from "@/components/account/workshop-bookings";
import { useBrandCopy, useStudioZone } from "@/components/brand/brand-provider";
import { BTN_CANCEL } from "@/components/ui/styles";
import { cn } from "@/lib/utils";
import { firstSlotAt, mayCancelPt, ptStanding, type BookingItem, type BookingPhase, type BookingType } from "@/lib/my-bookings";
import { ptCancelFailure } from "@/lib/pt-cancel-failure";
import {
  formatSlotRange,
  usePtSessionsApi,
  type CancelPtRequestResult,
  type RawPtRequest,
} from "@/lib/pt-sessions";
import { corporateWhatsappHref, WHATSAPP_COPY_KEY, type ApiCorporateRequest } from "@/lib/corporate";
import type { CancellationPolicy } from "@/lib/cancellation-policy";
import {
  bookingCancelLine,
  canCancelClass,
  cancelClosed,
  canStillCancel,
  CLASSPASS_CANCEL_LINE,
  memberCanCancel,
  ptCancelPrompt,
} from "@/lib/cancellation-copy";
import { formatClassTime, formatDate, formatPlainDate } from "@/lib/studio-time";
import { workshopBookingWhen } from "@/lib/workshop-dates";

/** What a cancelled booking's read sends of its cancellation: the server's own lines. */
interface CancelledLines {
  cancelled_at?: string | null;
  who_line?: string | null;
  outcome_line?: string | null;
}

/**
 * A cancelled card's who-and-when line and its outcome line, worded by the
 * backend's cancellation summary — the same sentences staff read — and shown
 * as sent.
 */
function Cancelled({ c }: { c: CancelledLines }) {
  const tz = useStudioZone();
  if (!c.outcome_line) return null;
  return (
    <div className="mt-2 space-y-0.5 text-xs">
      {c.cancelled_at && (
        <p className="text-muted tabular-nums">
          {c.who_line} · {formatDate(tz, c.cancelled_at)} · {formatClassTime(tz, c.cancelled_at)}
        </p>
      )}
      <p className="font-medium text-ink/80">{c.outcome_line}</p>
    </div>
  );
}

// ── The shell ────────────────────────────────────────────────────────────────

export const TYPE_LABEL: Record<BookingType, string> = {
  class: "Class",
  pt: "Private",
  workshop: "Workshop",
  corporate: "Corporate",
};

type Tone = "info" | "ok" | "muted" | "live";
const STATUS_TONE: Record<Tone, string> = {
  info: "bg-accent/10 text-accent-deep",
  ok: "bg-sage/15 text-sage",
  muted: "bg-ink/[0.06] text-muted",
  live: "bg-sage/15 text-sage",
};

/** What tapping the card opens: a detail overlay, or a page of its own. */
type CardOpen = { label: string } & ({ onOpen: () => void; href?: never } | { href: string; onOpen?: never });

interface Status {
  label: string;
  tone: Tone;
}

function BookingCard({
  type,
  stub,
  stubTone,
  status,
  title,
  when,
  details,
  qr,
  code,
  action,
  highlight,
  open,
  children,
}: {
  type: BookingType;
  stub: string | null;
  stubTone: "default" | "accent" | "muted";
  status?: Status | null;
  title: string;
  when?: React.ReactNode;
  /** Falsy entries (a detail the booking lacks) are skipped. */
  details: (string | null | false | undefined)[];
  qr?: { value: string; label: string; subLabel: string; booking?: WatchedBooking } | null;
  /** The booking code, in the footer beside the action. */
  code?: string | null;
  action?: React.ReactNode;
  highlight?: boolean;
  /** The whole card opens this; its QR, notes and action keep their own taps. */
  open?: CardOpen;
  children?: React.ReactNode;
}) {
  // A class is what most of the list is, so only the other kinds say theirs.
  const line = [type !== "class" && TYPE_LABEL[type], ...details].filter(Boolean).join(" · ");
  // One target stretched under the card, since a button cannot hold the
  // card's own (the class row's pattern, `class-row.tsx`).
  const target =
    "absolute inset-0 h-full w-full rounded-[inherit] hover:bg-ink/[0.02] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent transition-colors";
  return (
    <li
      className={cn(
        "relative list-none rounded-2xl bg-card border shadow-soft",
        highlight ? "border-accent/25" : "border-ink/5",
      )}
    >
      {open &&
        (open.href ? (
          <Link href={open.href} aria-label={open.label} className={target} />
        ) : (
          <button type="button" onClick={open.onOpen} aria-label={open.label} className={target} />
        ))}
      <div className={cn("flex items-start gap-3 p-4 sm:gap-4", open && "pointer-events-none relative")}>
        <DateStub iso={stub} tone={stubTone} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <p className="min-w-0 break-words font-semibold leading-snug text-ink">{title}</p>
            {status && (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold leading-none",
                  STATUS_TONE[status.tone],
                )}
              >
                {status.tone === "live" && <span className="h-1.5 w-1.5 rounded-full bg-sage animate-pulse" aria-hidden />}
                {status.label}
              </span>
            )}
          </div>
          <div className="mt-1 flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              {when && <p className="text-sm text-ink/80 tabular-nums">{when}</p>}
              {line && <p className="mt-1 break-words text-sm text-muted">{line}</p>}
              {children && <div className="pointer-events-auto">{children}</div>}
            </div>
            {qr && (
              <div className="pointer-events-auto shrink-0">
                <QrBadge value={qr.value} label={qr.label} subLabel={qr.subLabel} booking={qr.booking} />
              </div>
            )}
            {open && !qr && <ChevronRight className="h-4 w-4 shrink-0 text-ink/25" aria-hidden />}
          </div>
        </div>
      </div>
      {(code || action) && (
        <div className="relative flex min-h-[52px] flex-wrap items-center justify-between gap-2 border-t border-ink/5 px-4 py-1.5">
          <span className="font-mono text-xs tracking-wide text-muted">{code}</span>
          {action}
        </div>
      )}
    </li>
  );
}

const timeRange = (start: string, end: string, tz: string) => `${formatClassTime(tz, start)} – ${formatClassTime(tz, end)}`;

// ── Class ────────────────────────────────────────────────────────────────────

export function ClassBookingCard({
  booking: b,
  ongoing,
  onCancel,
  onOpen,
}: {
  booking: ApiBooking;
  ongoing: boolean;
  onCancel: (b: ApiBooking) => void;
  /** Tapping the card opens the class's detail. */
  onOpen?: (b: ApiBooking) => void;
}) {
  const tz = useStudioZone();
  const past = !ongoing && !canCancelClass(b.starts_at);
  const cancelled = b.state === "cancelled";
  const attended = b.check_in_state === "attended";
  // Only staff marking the member absent makes a No-show.
  const noShow = b.check_in_state === "no_show";
  // Cancellable until it starts or they check in; inside its window it is a
  // late cancel. One booked on ClassPass is cancelled on ClassPass.
  const open = memberCanCancel(b);
  const onClassPass = !cancelled && b.source === "classpass" && canCancelClass(b.starts_at);
  const deadline = `${formatDate(tz, b.cancel_deadline)} · ${formatClassTime(tz, b.cancel_deadline)}`;

  const status: Status | null = cancelled
    ? { label: "Cancelled", tone: "muted" }
    : attended
      ? { label: "Attended", tone: "ok" }
      : ongoing
        ? { label: "In progress", tone: "live" }
        : noShow
          ? { label: "No-show", tone: "muted" }
          : past
            ? null
            : { label: "Booked", tone: "ok" };

  return (
    <BookingCard
      type="class"
      stub={b.starts_at}
      stubTone={past || cancelled ? "muted" : ongoing ? "accent" : "default"}
      status={status}
      title={b.name}
      when={timeRange(b.starts_at, b.ends_at, tz)}
      details={[
        b.instructor?.name,
        b.location?.name,
      ]}
      qr={
        past || cancelled
          ? null
          : {
              value: b.qr_token,
              label: b.name,
              subLabel: `${formatDate(tz, b.starts_at)} · ${b.code}`,
              booking: { bookingId: b.booking_id, name: b.name, startsAt: b.starts_at, kind: "class" },
            }
      }
      code={past || cancelled ? null : b.code}
      highlight={ongoing}
      open={
        onOpen && {
          label: `Details: ${b.name}, ${formatDate(tz, b.starts_at)} ${timeRange(b.starts_at, b.ends_at, tz)}`,
          onOpen: () => onOpen(b),
        }
      }
      action={
        open && (
          <button type="button" onClick={() => onCancel(b)} className={cn(BTN_CANCEL, "-mr-1")}>
            <X className="h-4 w-4" aria-hidden />
            Cancel
          </button>
        )
      }
    >
      {open && (
        <p className="mt-2 text-xs text-muted">{bookingCancelLine(b, deadline)}</p>
      )}
      {onClassPass && <p className="mt-2 text-xs text-muted">{CLASSPASS_CANCEL_LINE}</p>}
      {cancelled && <Cancelled c={b} />}
    </BookingCard>
  );
}

// ── PT ───────────────────────────────────────────────────────────────────────

function ptStatus(r: RawPtRequest): Status | null {
  switch (ptStanding(r)) {
    case "pending":
      return { label: "Pending", tone: "info" };
    case "confirmed":
      return { label: "Booked", tone: "ok" };
    case "attended":
      return { label: "Attended", tone: "ok" };
    case "no_show":
      return { label: "No-show", tone: "muted" };
    // Where the session went is the outcome line under the card.
    case "expired":
      return { label: "Expired", tone: "muted" };
    case "cancelled":
      return { label: "Cancelled", tone: "muted" };
    default:
      // Held, never ticked: nothing to say, as a past class says nothing.
      return null;
  }
}

export function PtBookingCard({
  request: r,
  policy,
  onCancelled,
}: {
  request: RawPtRequest;
  policy: CancellationPolicy | null;
  onCancelled: (result: CancelPtRequestResult) => Promise<void>;
}) {
  const tz = useStudioZone();
  const scheduled = r.session ?? null;
  const slot0 = r.slots[0];
  const isPartner = r.role === "partner";
  const kind = r.session_type === "1on1" ? "1-on-1" : "2-on-1";
  // A scheduled session closes to members at the studio's PT window — the server
  // refuses after that, so the button goes before it would.
  const windowClosed =
    r.status === "scheduled" && !!scheduled && !!policy && !canStillCancel(scheduled.starts_at, policy.pt_window_hours);
  const canCancel = mayCancelPt(r);

  const when = scheduled ? (
    timeRange(scheduled.starts_at, scheduled.ends_at, tz)
  ) : slot0 ? (
    <>
      {formatSlotRange(slot0)}
      {r.slots.length > 1 && <span className="ml-1.5 text-xs font-normal text-muted">+{r.slots.length - 1} more</span>}
    </>
  ) : null;

  return (
    <BookingCard
      type="pt"
      stub={scheduled ? scheduled.starts_at : firstSlotAt(r, tz)}
      stubTone={r.status === "scheduled" ? "default" : r.status === "pending" ? "default" : "muted"}
      status={ptStatus(r)}
      title={`${kind} · ${r.class_name ?? "Any class type"}`}
      when={when}
      details={[
        scheduled?.instructor_name,
        r.location_name,
        scheduled?.room_name,
        isPartner ? `Hosted by ${r.host_name ?? "the host"}` : r.co_client_name && `With ${r.co_client_name}`,
      ]}
      qr={
        scheduled && r.booking && r.status === "scheduled"
          ? {
              value: r.booking.qr_token,
              label: `${kind} session`,
              subLabel: `${formatDate(tz, scheduled.starts_at)} · ${r.booking.code}`,
              booking: r.booking.id
                ? { bookingId: r.booking.id, name: `${kind} session`, startsAt: scheduled.starts_at, kind: "pt" }
                : undefined,
            }
          : null
      }
      code={r.status === "scheduled" ? r.booking?.code : null}
      action={
        canCancel &&
        (windowClosed && policy ? (
          <span className="text-xs text-muted">{cancelClosed(policy.pt_window_hours)}</span>
        ) : (
          <PtCancel
            requestId={r.id}
            label={r.status === "pending" ? "Cancel request" : "Cancel"}
            prompt={ptCancelPrompt(r.status === "pending" ? "pending" : "scheduled", policy)}
            windowHours={policy?.pt_window_hours ?? null}
            onCancelled={onCancelled}
          />
        ))
      }
    >
      {r.schedule_note && r.status === "scheduled" && (
        <StudioNote label="A different time from the ones you proposed">{r.schedule_note}</StudioNote>
      )}
      {r.status.startsWith("cancelled_") && <Cancelled c={r} />}
      {r.cancel_note && (r.status === "cancelled_before_scheduled" || r.status === "cancelled_after_scheduled") && (
        <StudioNote label="Why the studio cancelled">{r.cancel_note}</StudioNote>
      )}
      {r.message && (
        <blockquote className="mt-2 rounded-lg bg-ink/[0.04] px-3 py-1.5 text-xs italic text-muted">{r.message}</blockquote>
      )}
      {r.status === "pending" && r.slots.length > 1 && (
        <details className="mt-1">
          <summary className="cursor-pointer py-1.5 text-xs font-semibold text-accent-deep hover:text-accent">
            All proposed times
          </summary>
          <ul className="mt-1 space-y-0.5 text-xs text-muted">
            {r.slots.map((s, i) => (
              <li key={i}>
                {formatPlainDate(s.proposed_date)} · {formatSlotRange(s)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </BookingCard>
  );
}

/** A word from the studio on this booking — set apart from the member's own message. */
function StudioNote({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mt-2 rounded-lg border border-accent/15 bg-accent/5 px-3 py-2 text-xs">
      <p className="font-semibold text-accent-deep">{label}</p>
      <p className="mt-0.5 whitespace-pre-line break-words text-ink">{children}</p>
    </div>
  );
}

/** Cancel a PT request or session, asked in place before it is sent. */
function PtCancel({
  requestId,
  label,
  prompt,
  windowHours,
  onCancelled,
}: {
  requestId: string;
  label: string;
  prompt: string;
  windowHours: number | null;
  onCancelled: (result: CancelPtRequestResult) => Promise<void>;
}) {
  const ptApi = usePtSessionsApi();
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  async function handleCancel() {
    setCancelling(true);
    setCancelError(null);
    let result: CancelPtRequestResult;
    try {
      result = await ptApi.cancelRequest(requestId);
    } catch (err) {
      setCancelError(ptCancelFailure(err, windowHours));
      setCancelling(false);
      setConfirming(false);
      return;
    }
    await onCancelled(result);
  }

  if (!confirming) {
    return (
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1">
        {cancelError && (
          <span role="alert" className="min-w-0 text-xs text-error">
            {cancelError}
          </span>
        )}
        <button
          type="button"
          onClick={() => {
            setCancelError(null);
            setConfirming(true);
          }}
          className={cn(BTN_CANCEL, "-mr-1")}
        >
          <X className="h-4 w-4" aria-hidden />
          {label}
        </button>
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-2 py-1.5 text-sm sm:flex-row sm:items-center">
      <span className="text-muted sm:flex-1">{prompt}</span>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => setConfirming(false)}
          disabled={cancelling}
          className="flex-1 min-h-[40px] rounded-full border border-ink/10 px-4 font-semibold text-ink hover:border-ink/30 disabled:opacity-50 sm:flex-none"
        >
          Keep
        </button>
        <button
          type="button"
          onClick={handleCancel}
          disabled={cancelling}
          className="flex-1 min-h-[40px] rounded-full bg-error px-4 font-semibold text-inverse hover:bg-error/90 disabled:opacity-50 sm:flex-none"
        >
          {cancelling ? "Cancelling…" : "Confirm cancellation"}
        </button>
      </div>
    </div>
  );
}

// ── Workshop ─────────────────────────────────────────────────────────────────

export function WorkshopBookingCard({ booking: b, phase }: { booking: ApiWorkshopBooking; phase: BookingPhase }) {
  const tz = useStudioZone();
  const cancelled = b.state === "cancelled";
  // Over, or cancelled: no ticket, nothing left to change.
  const past = phase === "past" || cancelled;
  const status: Status | null = cancelled
    ? { label: "Cancelled", tone: "muted" }
    : b.check_in_state === "attended"
      ? { label: "Attended", tone: "ok" }
      : b.check_in_state === "no_show"
        ? { label: "No-show", tone: "muted" }
        : phase === "ongoing"
          ? { label: "In progress", tone: "live" }
          : past
            ? null
            : { label: "Booked", tone: "ok" };
  return (
    <BookingCard
      type="workshop"
      stub={b.starts_at}
      stubTone={past ? "muted" : phase === "ongoing" ? "accent" : "default"}
      status={status}
      title={b.workshop_name}
      when={workshopBookingWhen(b, tz)}
      details={[b.tier_name, b.location?.name]}
      // No QR: workshops are not checked in, and the desk refuses their codes.
      code={past ? null : b.code}
      open={{ label: `Workshop: ${b.workshop_name}`, href: `/workshops/${b.workshop_id}` }}
    >
      {/* No self-serve cancel: the studio arranges changes and refunds. */}
      {!past && <p className="mt-2 text-xs text-muted">To change or cancel, contact the studio.</p>}
      {cancelled && <Cancelled c={b} />}
    </BookingCard>
  );
}

// ── Any booking ──────────────────────────────────────────────────────────────

/**
 * The card for any booking in "Your bookings" — and for a day opened from My
 * practice, which lists the same cards. A class card opens its detail; a
 * workshop card its page.
 */
export function BookingRow({
  item,
  policy,
  onCancelClass,
  onOpenClass,
  onPtCancelled,
}: {
  item: BookingItem;
  policy: CancellationPolicy | null;
  onCancelClass: (b: ApiBooking) => void;
  onOpenClass: (b: ApiBooking, ongoing: boolean) => void;
  onPtCancelled: (result: CancelPtRequestResult) => Promise<void>;
}) {
  switch (item.type) {
    case "class": {
      const ongoing = item.phase === "ongoing";
      return (
        <ClassBookingCard
          booking={item.booking}
          ongoing={ongoing}
          onCancel={onCancelClass}
          onOpen={(b) => onOpenClass(b, ongoing)}
        />
      );
    }
    case "pt":
      return <PtBookingCard request={item.request} policy={policy} onCancelled={onPtCancelled} />;
    case "workshop":
      return <WorkshopBookingCard booking={item.booking} phase={item.phase} />;
    case "corporate":
      return <CorporateBookingCard request={item.request} />;
  }
}

// ── Corporate ────────────────────────────────────────────────────────────────

function corporateStatus(r: ApiCorporateRequest): Status {
  switch (r.status) {
    case "pending":
      return { label: "Pending", tone: "info" };
    case "scheduled":
      return { label: "Confirmed", tone: "ok" };
    case "attended":
      return { label: "Done", tone: "ok" };
    case "cancelled":
      return { label: "Cancelled", tone: "muted" };
  }
}

export function CorporateBookingCard({ request: r }: { request: ApiCorporateRequest }) {
  const tz = useStudioZone();
  // The studio's own number. A studio that has set none gets no button.
  const whatsapp = corporateWhatsappHref(useBrandCopy(WHATSAPP_COPY_KEY, ""), r.package.name);
  const s = r.session;
  return (
    <BookingCard
      type="corporate"
      stub={s?.starts_at ?? null}
      stubTone={r.status === "pending" || r.status === "scheduled" ? "default" : "muted"}
      status={corporateStatus(r)}
      title={r.package.name}
      when={s ? timeRange(s.starts_at, s.ends_at, tz) : null}
      details={[
        s?.instructor_name,
        s?.location_name,
        !s && r.status === "pending" && "Not scheduled yet",
      ]}
      action={
        r.status === "pending" &&
        whatsapp && (
          <a
            href={whatsapp}
            target="_blank"
            rel="noopener noreferrer"
            className="-mr-1 inline-flex min-h-[40px] items-center gap-1.5 rounded-full bg-ink px-4 text-sm font-semibold text-paper hover:bg-ink/90 transition-colors"
          >
            <MessageCircle className="h-4 w-4" aria-hidden />
            Arrange on WhatsApp
          </a>
        )
      }
    >
      {r.status === "pending" && (
        <p className="mt-2 text-xs text-muted">We&apos;ll arrange the date, place and instructor with you on WhatsApp.</p>
      )}
      {r.status === "cancelled" && <Cancelled c={r} />}
    </BookingCard>
  );
}
