"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CalendarPlus, CalendarX, X } from "lucide-react";
import { AccountPageHeader } from "@/components/account/account-page-header";
import { SegmentedTabs } from "@/components/account/segmented-tabs";
import { WaitlistCard, type ApiBooking } from "@/components/account/class-bookings";
import { BookingRow } from "@/components/account/booking-cards";
import { BookedClassOverlay } from "@/components/account/booked-class-overlay";
import { CancelBookingDialog, type CancelOutcome } from "@/components/account/cancel-booking-dialog";
import { LeaveWaitlistDialog } from "@/components/booking/leave-waitlist-dialog";
import { SubTabs } from "@/components/ui/sub-tabs";
import { StickyFilters } from "@/components/ui/sticky-filters";
import { EmptyState } from "@/components/ui/empty-state";
import { ContentLoading } from "@/components/ui/content-loading";
import { BTN_BOOK, BTN_SECONDARY, CARD } from "@/components/ui/styles";
import { ApiError, apiErrorCode as errCode, useApi } from "@/lib/api";
import { cn } from "@/lib/utils";
import { reportError } from "@/lib/report-error";
import { readBookingSources, settleOptional } from "@/lib/booking-sources";
import type { BookingKind } from "@/lib/booking-gaps";
import { MissingBookingsNote } from "@/components/account/missing-bookings-note";
import { useOnAttended } from "@/lib/use-attendance-watch";
import { leaveWaitlist, listWaitlist, waitlistRefusal, type ApiWaitlistEntry } from "@/lib/waitlist";
import { useCancellationPolicy } from "@/lib/cancellation-policy";
import { ptCancelResult, ptPolicyNote } from "@/lib/cancellation-copy";
import { useClientPackages } from "@/lib/use-client-packages";
import { corporateArrival } from "@/lib/corporate-return";
import { useStudioZone } from "@/components/brand/brand-provider";
import { CorporateRequestSent } from "@/components/corporate/corporate-request-sent";
import {
  bookingItems,
  openingPhase,
  sortForPhase,
  type BookingPhase,
  type BookingSources,
  type BookingType,
} from "@/lib/my-bookings";

type TypeFilter = "all" | BookingType;

const TYPE_OPTIONS: { value: TypeFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "class", label: "Classes" },
  { value: "pt", label: "Private" },
  { value: "workshop", label: "Workshops" },
  { value: "corporate", label: "Corporate" },
];

const PHASES: { value: BookingPhase; label: string }[] = [
  { value: "upcoming", label: "Upcoming" },
  { value: "ongoing", label: "Ongoing" },
  { value: "past", label: "Past" },
  { value: "cancelled", label: "Cancelled" },
];

const isType = (v: string | null): v is TypeFilter => TYPE_OPTIONS.some((o) => o.value === v);
const isPhase = (v: string | null): v is BookingPhase => PHASES.some((o) => o.value === v);

const PT_REQUEST_SENT = "Your request is in. We'll reach you on WhatsApp shortly to confirm the time.";

type Banner = { tone: "ok" | "warn" | "error"; text: string };

export default function YourBookingsPage() {
  return (
    <Suspense fallback={<ContentLoading label="Loading your bookings" />}>
      <YourBookings />
    </Suspense>
  );
}

/**
 * "Your bookings": every class, PT session or request, workshop and corporate
 * request the member holds, in one list — filtered by kind, and by Upcoming,
 * Ongoing, Past or Cancelled (`lib/my-bookings.ts`). The next one's ticket is on `/account`.
 * `?type=` and `?when=` open it filtered; the old per-kind pages redirect here.
 */
function YourBookings() {
  const tz = useStudioZone();
  const params = useSearchParams();
  const api = useApi();
  const policy = useCancellationPolicy();
  const { refetch: refetchPackages } = useClientPackages();

  const [type, setType] = useState<TypeFilter>(() => {
    const t = params.get("type");
    return isType(t) ? t : "all";
  });
  // The tab the member chose, or the address named; until then, `openingPhase`.
  const [chosenPhase, setPhase] = useState<BookingPhase | null>(() => {
    const w = params.get("when");
    return isPhase(w) ? w : null;
  });
  const submitted = params.get("submitted") === "pt" ? PT_REQUEST_SENT : null;
  // A corporate package just bought: the celebration and the WhatsApp button (§6.2).
  const [arrival] = useState(() => corporateArrival(new URLSearchParams(params.toString())));

  const [src, setSrc] = useState<BookingSources | null>(null);
  const [waitlisted, setWaitlisted] = useState<ApiWaitlistEntry[]>([]);
  const [loadError, setLoadError] = useState(false);
  // The kinds that could not be read: named above the list, never drawn as none.
  const [missing, setMissing] = useState<BookingKind[]>([]);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [cancelTarget, setCancelTarget] = useState<ApiBooking | null>(null);
  const [opened, setOpened] = useState<{ booking: ApiBooking; ongoing: boolean } | null>(null);
  const [leaveTarget, setLeaveTarget] = useState<ApiWaitlistEntry | null>(null);
  const [leaving, setLeaving] = useState(false);

  const reload = useCallback(async () => {
    setLoadError(false);
    try {
      // A failed waitlist read, like the other optional lists
      // (`readBookingSources`), must not blank the member's classes — and must
      // not be drawn as an empty waitlist either: it is named above the list.
      const [read, waitlist] = await Promise.all([
        readBookingSources(api),
        settleOptional({ waitlist: { scope: "bookings-waitlist", read: listWaitlist(api) } }),
      ]);
      setSrc(read.sources);
      setWaitlisted((waitlist.loaded.waitlist as ApiWaitlistEntry[] | undefined) ?? []);
      setMissing([...read.missing, ...waitlist.missing]);
    } catch (err) {
      reportError(err, { scope: "bookings" });
      setLoadError(true);
    }
  }, [api]);

  useEffect(() => {
    reload();
  }, [reload]);
  // A QR closed on Attended: its card says so without a reload.
  useOnAttended(() => void reload());

  const items = useMemo(() => (src ? bookingItems(src, Date.now(), tz) : []), [src, tz]);
  const ofType = useMemo(
    () => items.filter((i) => type === "all" || i.type === type),
    [items, type],
  );
  const phase = chosenPhase ?? openingPhase(ofType);
  const counts = useMemo(() => {
    const c: Record<BookingPhase, number> = { upcoming: 0, ongoing: 0, past: 0, cancelled: 0 };
    for (const i of ofType) c[i.phase] += 1;
    return c;
  }, [ofType]);
  const rows = useMemo(() => sortForPhase(ofType.filter((i) => i.phase === phase), phase), [ofType, phase]);
  const showWaitlist = phase === "upcoming" && (type === "all" || type === "class") && waitlisted.length > 0;

  const changed = reload;

  async function onClassCancelled(outcome: CancelOutcome) {
    setCancelTarget(null);
    setBanner({ tone: outcome.tone, text: outcome.text });
    if (outcome.cancelled || outcome.stale) await changed();
  }

  async function confirmLeave() {
    if (!leaveTarget) return;
    setLeaving(true);
    try {
      await leaveWaitlist(api, leaveTarget.id);
      setBanner({ tone: "ok", text: "Left the waitlist." });
    } catch (err) {
      const out = waitlistRefusal(errCode(err), err instanceof ApiError ? err.body : null);
      setBanner({
        tone: "error",
        text: out?.kind === "message" ? out.msg : "Couldn't leave the waitlist. Please try again.",
      });
    } finally {
      // Everyone behind the member moves up, so positions are re-read, not guessed.
      await reload();
      setLeaving(false);
      setLeaveTarget(null);
    }
  }

  return (
    <div>
      <AccountPageHeader
        title="My bookings"
        action={
          <Link href="/" className={cn(BTN_BOOK, "hidden sm:inline-flex min-h-[44px]")}>
            <CalendarPlus className="h-4 w-4" aria-hidden />
            Book a class
          </Link>
        }
      />

      {submitted && (
        <div role="status" className="mb-5 rounded-xl border border-sage/30 bg-sage/10 px-4 py-3 text-sm text-ink">
          {submitted}
        </div>
      )}

      {arrival && (
        <CorporateRequestSent
          packageId={arrival.packageId}
          sessionId={arrival.sessionId}
          requests={src?.corporate ?? null}
          onSynced={reload}
        />
      )}

      {banner && (
        <div
          role="status"
          className={cn(
            "mb-4 flex items-start justify-between gap-3 rounded-xl border p-3 text-sm text-ink",
            banner.tone === "ok" && "border-sage/25 bg-sage/10",
            banner.tone === "warn" && "border-warning/30 bg-warning/10",
            banner.tone === "error" && "border-error/25 bg-error/10",
          )}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Dismiss"
            className="shrink-0 text-muted hover:text-ink transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* As the packages page reads: when first, as pills, then which kind, as words on a hairline. */}
      <StickyFilters className="mb-4">
        <SegmentedTabs
          label="When"
          tabs={PHASES}
          value={phase}
          onChange={setPhase}
          // A count is hidden while part of the bookings is missing: a number
          // that is short, with nothing saying so, reads as the whole.
          counts={src && missing.length === 0 ? counts : undefined}
          centered
          className="mb-2"
        />
        <SubTabs label="Booking type" tabs={TYPE_OPTIONS} value={type} onChange={setType} centered />
      </StickyFilters>

      {!src && !loadError ? (
        <ContentLoading label="Loading your bookings" />
      ) : loadError ? (
        <div className={cn(CARD, "p-8 text-center")}>
          <p className="text-sm text-muted">Couldn&apos;t load your bookings.</p>
          <button type="button" onClick={reload} className={cn(BTN_SECONDARY, "mt-4 min-h-[44px]")}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <MissingBookingsNote missing={missing} onRetry={reload} className="mb-4" />
          {showWaitlist && (
            <section aria-labelledby="waitlisted-heading" className="mb-5">
              <h3 id="waitlisted-heading" className="mb-2 text-xs font-bold uppercase tracking-wider text-muted">
                Waitlisted
              </h3>
              <div className="space-y-3">
                {waitlisted.map((e) => (
                  <WaitlistCard key={e.id} entry={e} onLeave={setLeaveTarget} />
                ))}
              </div>
            </section>
          )}

          {rows.length === 0 ? (
            // No empty state while a kind is missing: "nothing here" would be a
            // claim about bookings that were not read (the note above says so).
            showWaitlist || missing.length > 0 ? null : (
              <div className={CARD}>
                <EmptyState icon={CalendarX} {...emptyCopy(type, phase)} />
              </div>
            )
          ) : (
            <ul className="space-y-3">
              {rows.map((i) => (
                <BookingRow
                  key={i.key}
                  item={i}
                  policy={policy}
                  onCancelClass={setCancelTarget}
                  onOpenClass={(booking, ongoing) => setOpened({ booking, ongoing })}
                  onPtCancelled={async (result) => {
                    const r = ptCancelResult(result.refundOutcome, result.refundedSessions);
                    setBanner({ tone: r.tone, text: r.text });
                    await changed();
                    await refetchPackages();
                  }}
                />
              ))}
            </ul>
          )}
        </>
      )}

      {(type === "pt" || type === "all") && src && src.pt.length > 0 && (
        <p className="mt-8 text-xs leading-relaxed text-muted">{ptPolicyNote(policy)}</p>
      )}

      {opened && (
        <BookedClassOverlay
          booking={opened.booking}
          ongoing={opened.ongoing}
          onCancel={(b) => {
            setOpened(null);
            setCancelTarget(b);
          }}
          onClose={() => setOpened(null)}
        />
      )}

      {cancelTarget && (
        <CancelBookingDialog
          booking={cancelTarget}
          policy={policy}
          onDone={onClassCancelled}
          onClose={() => setCancelTarget(null)}
        />
      )}

      {leaveTarget && (
        <LeaveWaitlistDialog
          classTitle={leaveTarget.name}
          startsAt={leaveTarget.starts_at}
          position={leaveTarget.position}
          leaving={leaving}
          onConfirm={confirmLeave}
          onClose={() => setLeaveTarget(null)}
        />
      )}
    </div>
  );
}

/** An empty list is a way in: to the page where that kind is booked. */
function emptyCopy(type: TypeFilter, phase: BookingPhase) {
  const noun = {
    all: "bookings",
    class: "classes",
    pt: "private sessions",
    workshop: "workshops",
    corporate: "corporate requests",
  }[type];
  const title = {
    upcoming: `No upcoming ${noun}`,
    ongoing: `No ${noun} in progress`,
    past: `No past ${noun}`,
    cancelled: `No cancelled ${noun}`,
  }[phase];
  const cta =
    type === "pt"
      ? { href: "/private-sessions", label: "Request a session" }
      : type === "workshop"
        ? { href: "/workshops", label: "Browse workshops" }
        : type === "corporate"
          ? { href: "/packages#corporate", label: "See corporate packages" }
          : { href: "/", label: "See the schedule" };
  return phase === "upcoming" ? { title, cta } : { title };
}
