"use client";

/**
 * The ticket for what the member is about to walk into — a class, a PT
 * session or a workshop, each in its own colour — with one tap to a
 * full-screen QR and the typed code for check-in. A workshop is not checked
 * in, so its ticket carries the booking code alone.
 *
 * A class already running comes first: a member who arrives late still has
 * something to show the desk, and the desk can still scan it until the day is
 * out. `/me/bookings/upcoming` stops at the start time, so a running class is
 * found the way Your bookings finds its Ongoing ones — in `/past`, not yet
 * ended. `ComingUp` (`coming-up.tsx`) loads it and adds the Cancel.
 */
import { useCallback, useState } from "react";
import { CheckCircle2, MapPin, QrCode, UserRound } from "lucide-react";
import { QrFullScreen } from "@/components/account/qr-badge";
import { DateStub } from "@/components/account/date-stub";
import type { ApiBooking } from "@/components/account/class-bookings";
import { cn } from "@/lib/utils";
import { formatClassTime, formatDate } from "@/lib/studio-time";
import { useStudioZone } from "@/components/brand/brand-provider";

/**
 * A confirmed class running now (started, not ended), else the soonest
 * upcoming one. Sorted here rather than trusting the order it arrived in.
 */
export function nextClass(upcoming: ApiBooking[], past: ApiBooking[], now: number): ApiBooking | null {
  const byStart = (a: ApiBooking, b: ApiBooking) => a.starts_at.localeCompare(b.starts_at);
  const running = past
    .filter((b) => b.state === "confirmed" && new Date(b.ends_at).getTime() > now)
    .sort(byStart);
  const next = upcoming.filter((b) => b.state === "confirmed").sort(byStart);
  return running[0] ?? next[0] ?? null;
}

/** What the ticket stands in for; each wears its own colour. */
export type TicketKind = "class" | "pt" | "workshop";

/** One booking the member will walk into, whatever kind it is. */
export interface Ticket {
  kind: TicketKind;
  name: string;
  starts_at: string;
  location: string | null;
  instructor: string | null;
  /** Null on a workshop: the check-in desk refuses its code. */
  qr_token: string | null;
  /** The booking the open QR watches for the desk's scan; null where there is none to watch. */
  bookingId: string | null;
  code: string;
  attended: boolean;
}

const TICKET_TONE: Record<TicketKind, { card: string; qr?: string; eyebrow: string }> = {
  class: { card: "bg-accent", qr: "text-accent-deep", eyebrow: "My next class" },
  pt: { card: "ticket-gold", qr: "text-gold-deep", eyebrow: "My next PT session" },
  workshop: { card: "bg-green", eyebrow: "My next workshop" },
};

export function classTicket(b: ApiBooking): Ticket {
  return {
    kind: "class",
    name: b.name,
    starts_at: b.starts_at,
    location: b.location?.name ?? null,
    instructor: b.instructor?.name ?? null,
    qr_token: b.qr_token,
    bookingId: b.booking_id,
    code: b.code,
    attended: b.check_in_state === "attended",
  };
}

/**
 * The ticket for the member's next booking. `onCancel` adds a Cancel beside
 * the QR — passed only where the member can still cancel, so the ticket never
 * offers what the server will refuse.
 */
export function NextTicketCard({
  ticket,
  onCancel,
  className = "mb-6",
}: {
  ticket: Ticket;
  onCancel?: () => void;
  className?: string;
}) {
  const tz = useStudioZone();
  // The QR stays the booking it was opened for, whatever the ticket reads as next.
  const [shown, setShown] = useState<Ticket | null>(null);
  const closeQr = useCallback(() => setShown(null), []);

  const tone = TICKET_TONE[ticket.kind];
  const attended = ticket.attended;
  const running = new Date(ticket.starts_at).getTime() <= Date.now();

  return (
    <section
      data-testid="next-class-card"
      data-kind={ticket.kind}
      aria-labelledby="next-class-heading"
      className={cn("relative overflow-hidden rounded-2xl text-inverse p-5 sm:p-6 shadow-hover", tone.card, className)}
    >
      {/* The perforation between stub and ticket: two notches and a dashed
          seam, so the card reads as the ticket it stands in for. */}
      {/* Centred in the gap after the stub: padding + stub width + half the gap. */}
      <span aria-hidden className="pointer-events-none absolute left-[4.75rem] sm:left-[5.125rem] -top-2.5 h-5 w-5 rounded-full bg-paper" />
      <span aria-hidden className="pointer-events-none absolute left-[4.75rem] sm:left-[5.125rem] -bottom-2.5 h-5 w-5 rounded-full bg-paper" />
      <span aria-hidden className="pointer-events-none absolute left-[5.375rem] sm:left-[5.75rem] top-5 bottom-5 border-l border-dashed border-inverse/25" />

      <div className="flex gap-5 sm:gap-6">
        <DateStub iso={ticket.starts_at} tone="accent" className="bg-inverse/10 self-start" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <h2
              id="next-class-heading"
              className="text-[11px] font-bold uppercase tracking-[0.14em] text-inverse/70"
            >
              {running ? "Happening now" : tone.eyebrow}
            </h2>
            {attended && (
              <span
                data-testid="next-class-checked-in"
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-inverse/15 px-2.5 py-1 text-xs font-semibold text-inverse"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                Attended
              </span>
            )}
          </div>
          <p className="mt-1.5 text-xl font-extrabold leading-tight break-words">{ticket.name}</p>
          <p className="mt-1 text-sm font-semibold text-inverse/90">{formatClassTime(tz, ticket.starts_at)}</p>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-inverse/75">
            {ticket.location && (
              <span className="inline-flex items-center gap-1 min-w-0">
                <MapPin className="h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{ticket.location}</span>
              </span>
            )}
            {ticket.instructor && (
              <span className="inline-flex items-center gap-1 min-w-0">
                <UserRound className="h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{ticket.instructor}</span>
              </span>
            )}
          </div>
          {!ticket.qr_token && (
            <p className="mt-2 text-sm text-inverse/75">
              Booking code <span className="font-mono font-semibold tracking-wide text-inverse">{ticket.code}</span>
            </p>
          )}
        </div>
      </div>
      {(ticket.qr_token || onCancel) && (
        <div className="mt-5 flex gap-2">
          {ticket.qr_token && (
            <button
              type="button"
              data-testid="next-class-show-qr"
              onClick={() => setShown(ticket)}
              aria-haspopup="dialog"
              className={cn(
                "inline-flex flex-1 min-h-[48px] items-center justify-center gap-2 rounded-full bg-inverse px-5 text-base font-bold hover:bg-inverse/90 transition-colors sm:flex-none focus-visible:outline-inverse",
                tone.qr,
              )}
            >
              <QrCode className="h-5 w-5" />
              Show my QR
            </button>
          )}
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              aria-haspopup="dialog"
              className="inline-flex shrink-0 min-h-[48px] items-center justify-center rounded-full bg-error px-5 text-sm font-semibold text-inverse hover:bg-error/90 transition-colors focus-visible:outline-inverse"
            >
              Cancel
            </button>
          )}
        </div>
      )}

      {shown?.qr_token && (
        <QrFullScreen
          value={shown.qr_token}
          code={shown.code}
          title={shown.name}
          subtitle={[formatDate(tz, shown.starts_at), formatClassTime(tz, shown.starts_at), shown.location]
            .filter(Boolean)
            .join(" · ")}
          booking={
            shown.bookingId && shown.kind !== "workshop"
              ? { bookingId: shown.bookingId, name: shown.name, startsAt: shown.starts_at, kind: shown.kind }
              : undefined
          }
          onClose={closeQr}
        />
      )}
    </section>
  );
}
