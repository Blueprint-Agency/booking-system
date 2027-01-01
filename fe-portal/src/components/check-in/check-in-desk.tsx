"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@/components/ui/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  ArrowRight,
  CalendarX,
  Check,
  CheckCircle2,
  Info,
  KeyRound,
  Loader2,
  QrCode,
  RefreshCw,
  ScanLine,
  Users,
} from "lucide-react";
import { Badge, Button, EmptyState, Input, Label, PageHeader } from "@/components/ui";
import { NoShowDialog, type NoShowTarget } from "@/components/check-in/attendance-buttons";
import { DeskRoster, Progress } from "@/components/check-in/desk-roster";
import { QrScanner } from "@/components/check-in/qr-scanner";
import { ApiError } from "@/lib/api";
import {
  checkInBase,
  checkInErrorMessage,
  createScanGate,
  deskHref,
  notMarkedCount,
  notMarkedTitle,
  nowLineIndex,
  parseDeskParams,
  pickActiveSession,
  scanDetail,
  sessionKey,
  sessionPhase,
  type CheckInAudience,
  type CheckInDay,
  type DeskParams,
  type CheckInRosterRow,
  type CheckInSession,
  type ScanResult,
  type SessionPhase,
} from "@/lib/check-in";
import { formatPlainDay, formatTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { localDay } from "@/lib/local-day";
import { markedStates } from "@/lib/attendance";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { useAttention } from "@/components/attention/attention-provider";

/**
 * The check-in desk — one component for both audiences. The admin desk
 * sees every session of the day at the workspace switcher's location; the
 * instructor desk the sessions they teach. The day is today unless a past one
 * is picked in the header or named by a link. That difference is the backend's
 * (the instructor mount refuses anyone else's booking), so here `audience`
 * only picks the endpoint and whether a member's name opens their profile.
 *
 * Two views. **Scan** is the door: the camera stays armed, the code box is the
 * fallback, and the banner says what the last scan did in the server's own
 * words. **Rosters** is the day's sessions down the side and the picked one's
 * members beside it, to tick someone in by hand, or to add someone who came to
 * a class without booking, on the day or after it. Both stay mounted, so a
 * scan's roster and a half-typed search survive a switch; only the camera
 * closes while Rosters is up (it re-opens itself on the way back).
 */

/** A roster that another desk is also ticking drifts; re-read it this often. */
const ROSTER_REFRESH_MS = 60_000;
/** The clock that moves "ongoing" / "next" along without a reload. */
const CLOCK_TICK_MS = 30_000;

type View = "scan" | "rosters";

type Banner =
  | {
      tone: "success" | "info";
      outcome: ScanResult["outcome"];
      title: string;
      detail: string;
      at: number;
      /** The scanned session, so Open roster shows it even after another is picked. */
      sessionKey: string;
    }
  | { tone: "error"; outcome: string; title: string; detail: string; at: number };

const PHASE_BADGE: Record<SessionPhase, { label: string; tone: "neutral" | "accent" | "warning" | "sage" }> = {
  not_open: { label: "Later", tone: "neutral" },
  open: { label: "Attendance open", tone: "accent" },
  ongoing: { label: "Ongoing", tone: "warning" },
  ended: { label: "Ended", tone: "neutral" },
};

function sessionLine(timezone: string, s: Pick<CheckInSession, "starts_at" | "ends_at">) {
  return `${formatTime(timezone, s.starts_at)}–${formatTime(timezone, s.ends_at)}`;
}

function attendedCount(s: CheckInSession) {
  return s.roster.filter((r) => r.check_in_state === "attended").length;
}

function scanBanner(timezone: string, res: ScanResult, showLocation: boolean): Banner {
  const detail = scanDetail(timezone, res, { showLocation });
  const key = sessionKey(res.session);
  return res.outcome === "checked_in"
    ? {
        tone: "success",
        outcome: res.outcome,
        title: `${res.member.name} attended`,
        detail,
        at: Date.now(),
        sessionKey: key,
      }
    : {
        tone: "info",
        outcome: res.outcome,
        title: `${res.member.name} was already marked attended`,
        detail: res.message || detail,
        at: Date.now(),
        sessionKey: key,
      };
}

function refusalBanner(err: unknown): Banner {
  const code =
    err instanceof ApiError ? ((err.body as { error?: string } | null)?.error ?? `http_${err.status}`) : "network";
  return {
    tone: "error",
    outcome: code,
    title: notMarkedTitle(err),
    detail: checkInErrorMessage(err, "Couldn't mark attendance"),
    at: Date.now(),
  };
}

/**
 * The desk reads `?date=&session=` (see `parseDeskParams`), so it sits under a
 * Suspense boundary and starts afresh whenever the link changes.
 */
export function CheckInDesk({ audience }: { audience: CheckInAudience }) {
  return (
    <Suspense fallback={null}>
      <CheckInDeskFromLink audience={audience} />
    </Suspense>
  );
}

function CheckInDeskFromLink({ audience }: { audience: CheckInAudience }) {
  const search = useSearchParams();
  const params = parseDeskParams(search);
  return (
    <div>
      {/* Outside the keyed desk: a date typed a digit at a time keeps its focus as the day under it changes. */}
      <PageHeader title="Attendance" actions={<DayPicker audience={audience} date={params.date} />} />
      <Desk key={search.toString()} audience={audience} params={params} />
    </div>
  );
}

/**
 * The day the desk shows: today, or a past one whose attendance needs putting
 * right. Only a complete day from the past or today is opened, so the
 * half-typed years a date field reports on the way to one are not.
 */
function DayPicker({ audience, date }: { audience: CheckInAudience; date: string | null }) {
  const timezone = useStudioZone();
  const router = useRouter();
  // On a clock of its own, so a desk left open past midnight moves to the new day.
  const [today, setToday] = useState(() => localDay(timezone));
  useEffect(() => {
    const clock = window.setInterval(() => setToday(localDay(timezone)), CLOCK_TICK_MS);
    return () => window.clearInterval(clock);
  }, [timezone]);
  const shown = date ?? today;
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <Input
      type="date"
      aria-label="Day"
      data-testid="check-in-day"
      className="h-[44px] w-auto lg:h-10"
      min="2000-01-01"
      max={today}
      value={typed ?? shown}
      onChange={(e) => {
        const next = e.target.value;
        setTyped(next);
        if (!next || !e.target.validity.valid) return;
        router.replace(deskHref(`/${audience}/check-in`, { date: next === today ? null : next }), { scroll: false });
      }}
      onBlur={() => setTyped(null)}
    />
  );
}

function Desk({ audience, params }: { audience: CheckInAudience; params: DeskParams }) {
  const { api, accessibleLocations, activeLocationId } = useWorkspace();
  // A mark can finish a session the bell counts, so the bell is read again too.
  const { refresh: refreshAttention } = useAttention();
  const timezone = useStudioZone();
  const base = checkInBase(audience);

  // The admin desk follows the workspace switcher's location (the one filter
  // at the top of the portal); an instructor's desk is already narrowed to
  // their own sessions.
  const locationId = audience === "admin" && accessibleLocations.length > 1 ? activeLocationId : null;
  // A scan's banner names its Location only where there is more than one it could mean.
  const manyLocations = accessibleLocations.length > 1;

  // A link may name another day and a session on it (an overdue check-in); the
  // wrapper remounts this desk when the link changes.
  const { date: linkDate, session: linkSession } = params;
  const otherDay = linkDate !== null && linkDate !== localDay(timezone);

  // A scan closes with its session's day, so another day opens on its rosters.
  const [view, setView] = useState<View>(linkSession || otherDay ? "rosters" : "scan");
  const what = otherDay ? "that day's sessions" : "today's sessions";
  const [day, setDay] = useState<CheckInDay | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pickedKey, setPickedKey] = useState<string | null>(linkSession);
  const [now, setNow] = useState(() => new Date());

  const [code, setCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const scanningRef = useRef(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const gateRef = useRef(createScanGate());
  const codeRef = useRef<HTMLInputElement>(null);

  const [busyBookingId, setBusyBookingId] = useState<string | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [noShowFor, setNoShowFor] = useState<NoShowTarget | null>(null);
  /** What the last mark on a roster did, for a screen reader: on screen the row shows it. */
  const [announced, setAnnounced] = useState("");

  // The latest request wins: a slow answer for the old location must not
  // overwrite the new one. `loading` is raised by whoever asks for a visible
  // reload (the Refresh button), never from inside here.
  const loadSeq = useRef(0);
  const load = useCallback(
    async (opts: { quiet?: boolean } = {}) => {
      if (!api) return;
      const seq = ++loadSeq.current;
      try {
        const query = {
          ...(locationId ? { location_id: locationId } : {}),
          ...(otherDay && linkDate ? { date: linkDate } : {}),
        };
        const res = await api.get<CheckInDay>(base, Object.keys(query).length ? query : undefined);
        if (seq !== loadSeq.current) return;
        setDay(res);
        setLoadError(null);
      } catch (err) {
        if (seq !== loadSeq.current) return;
        // A background refresh that fails keeps the roster on screen.
        if (!opts.quiet) setLoadError(checkInErrorMessage(err, `Couldn't load ${what}`));
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [api, base, locationId, otherDay, linkDate, what],
  );

  // Subscribe to the backend: read now, then every minute. Both reads land in
  // timer callbacks, so this effect itself sets no state.
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    const refresh = window.setInterval(() => void load({ quiet: true }), ROSTER_REFRESH_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(refresh);
    };
  }, [load]);

  useEffect(() => {
    const clock = window.setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => window.clearInterval(clock);
  }, []);

  const sessions = useMemo(
    () =>
      [...(day?.sessions ?? [])].sort(
        (a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime(),
      ),
    [day],
  );

  // The session at the door right now — the one running, else the next.
  const currentKey = pickActiveSession(sessions, now);
  const current = sessions.find((s) => sessionKey(s) === currentKey) ?? null;
  // What Rosters shows: whatever was picked (or last scanned), else the current one.
  const selectedKey =
    pickedKey && sessions.some((s) => sessionKey(s) === pickedKey) ? pickedKey : currentKey;
  const selected = sessions.find((s) => sessionKey(s) === selectedKey) ?? null;

  const submitScan = useCallback(
    async (body: { qr_token: string } | { code: string }) => {
      if (!api || scanningRef.current) return false;
      scanningRef.current = true;
      setScanning(true);
      try {
        const res = await api.post<ScanResult>(`${base}/scan`, body);
        setBanner(scanBanner(timezone, res, manyLocations));
        setPickedKey(sessionKey(res.session));
        void load({ quiet: true });
        refreshAttention();
        return true;
      } catch (err) {
        setBanner(refusalBanner(err));
        return false;
      } finally {
        scanningRef.current = false;
        setScanning(false);
      }
    },
    [api, base, load, refreshAttention, timezone, manyLocations],
  );

  const onQrToken = useCallback(
    (token: string) => {
      if (!token || scanningRef.current) return;
      if (!gateRef.current.admit(token, Date.now())) return;
      void submitScan({ qr_token: token });
    },
    [submitScan],
  );

  async function onCodeSubmit(e: React.FormEvent) {
    e.preventDefault();
    const typed = code.trim();
    if (!typed) {
      codeRef.current?.focus();
      return;
    }
    const ok = await submitScan({ code: typed });
    if (ok) setCode("");
    else codeRef.current?.select();
  }

  /** Draw a mark that went through at once, then read the day again behind it. */
  function showMarked(bookingId: string, to: "attended" | "pending" | "no_show") {
    const attended = to === "attended";
    setDay((prev) =>
      prev
        ? {
            ...prev,
            sessions: prev.sessions.map((s) => ({
              ...s,
              roster: s.roster.map((r) =>
                r.booking_id === bookingId
                  ? {
                      ...r,
                      ...markedStates(to),
                      method: attended ? "manual" : null,
                      checked_in_at: attended ? new Date().toISOString() : null,
                    }
                  : r,
              ),
            })),
          }
        : prev,
    );
    void load({ quiet: true });
    refreshAttention();
  }

  async function mark(row: CheckInRosterRow, attended: boolean) {
    if (!api || busyBookingId) return;
    setBusyBookingId(row.booking_id);
    setRosterError(null);
    try {
      await api.post(`${base}/manual`, { booking_id: row.booking_id, attended });
      showMarked(row.booking_id, attended ? "attended" : "pending");
      setAnnounced(
        attended
          ? `${row.name} is marked attended.`
          : row.check_in_state === "no_show"
            ? `${row.name} is no longer a no-show.`
            : `${row.name} is no longer marked attended.`,
      );
    } catch (err) {
      setRosterError(`${row.name}: ${checkInErrorMessage(err, attended ? "Couldn't mark attendance" : "Couldn't undo that")}`);
      void load({ quiet: true });
    } finally {
      setBusyBookingId(null);
    }
  }

  const reload = () => {
    setLoading(true);
    void load();
  };

  const openRoster = (key: string | null) => {
    if (key) setPickedKey(key);
    setRosterError(null);
    setView("rosters");
  };

  return (
    <div>
      {otherDay && linkDate && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm shadow-soft">
          <span>
            Showing {formatPlainDay(linkDate)}, not today. You can still mark attendance.
          </span>
          <Link
            href={deskHref(`/${audience}/check-in`, {})}
            className="inline-flex min-h-[44px] items-center font-medium text-accent hover:underline lg:min-h-0"
          >
            Back to today
          </Link>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <ViewSwitch view={view} onChange={setView} sessionCount={day ? sessions.length : null} />
        <Button
          type="button"
          variant="secondary"
          className="h-[44px] lg:h-10"
          onClick={reload}
          disabled={loading}
          aria-label={`Refresh ${what}`}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
        </Button>
      </div>

      <div
        id="check-in-panel-scan"
        role="tabpanel"
        aria-labelledby="check-in-tab-scan"
        hidden={view !== "scan"}
        className="mt-5"
      >
        <div className="space-y-4">
          <ResultBanner
            banner={banner}
            scanning={scanning}
            onOpenRoster={
              // Only a session on today's list has a roster here: a code can find
              // one at another location, which this desk does not list.
              banner && banner.tone !== "error" && sessions.some((s) => sessionKey(s) === banner.sessionKey)
                ? () => openRoster(banner.sessionKey)
                : undefined
            }
          />

          <div className="grid gap-4 md:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
            <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5">
              <div className="mb-3 flex items-center gap-2">
                <QrCode className="h-4 w-4 text-muted" />
                <h2 className="text-base font-semibold text-ink">Scan QR code</h2>
              </div>
              {/* Unmounted while Rosters is up, so a hidden camera never checks anyone in unseen. */}
              {view === "scan" && <QrScanner onToken={onQrToken} />}
            </section>

            <div className="flex min-w-0 flex-col gap-4">
              <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5">
                <div className="mb-3 flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-muted" />
                  <h2 className="text-base font-semibold text-ink">Type a booking code</h2>
                </div>
                <form className="space-y-3" onSubmit={onCodeSubmit} noValidate>
                  <Label htmlFor="check-in-code" className="sr-only">
                    Booking code
                  </Label>
                  <Input
                    id="check-in-code"
                    ref={codeRef}
                    data-testid="check-in-code-input"
                    aria-label="Booking code"
                    placeholder="RT-XXXXXX"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    enterKeyHint="go"
                    maxLength={40}
                    className="h-12 font-mono text-base uppercase tracking-wider"
                  />
                  <Button
                    type="submit"
                    size="lg"
                    className="w-full"
                    disabled={scanning}
                    data-testid="check-in-code-submit"
                  >
                    {scanning ? <Loader2 className="h-5 w-5 animate-spin" /> : <Check className="h-5 w-5" />}
                    Mark attended
                  </Button>
                </form>
              </section>

              {current && !otherDay && (
                <AtTheDoor session={current} now={now} onOpen={() => openRoster(sessionKey(current))} />
              )}
            </div>
          </div>
        </div>
      </div>

      <div
        id="check-in-panel-rosters"
        role="tabpanel"
        aria-labelledby="check-in-tab-rosters"
        hidden={view !== "rosters"}
        className="mt-5"
      >
        {loading && !day ? (
          <div className="flex h-40 items-center justify-center gap-2 rounded-xl border border-border bg-card text-sm text-muted shadow-soft">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading {what}…
          </div>
        ) : loadError && !day ? (
          <LoadFailure
            what={what}
            onRetry={reload}
            className="rounded-xl border border-border bg-card"
          />
        ) : sessions.length === 0 ? (
          <EmptyState
            icon={CalendarX}
            title={otherDay ? "No sessions that day" : "No sessions today"}
            description={
              otherDay
                ? "Nothing here for that day. Cancelled sessions aren't listed."
                : audience === "admin"
                ? "Nothing on the schedule here today. A scanned code still finds its own session."
                : "You aren't teaching anything today."
            }
          />
        ) : (
          <div className="grid items-start gap-4 md:grid-cols-[minmax(0,250px)_minmax(0,1fr)] 2xl:grid-cols-[minmax(0,280px)_minmax(0,1fr)] 2xl:gap-5">
            <SessionRail
              visible={view === "rosters"}
              day={day}
              otherDay={otherDay}
              sessions={sessions}
              selectedKey={selectedKey}
              now={now}
              onPick={(key) => {
                setPickedKey(key);
                setRosterError(null);
              }}
            />
            {selected && (
              <DeskRoster
                key={selectedKey}
                audience={audience}
                session={selected}
                phase={sessionPhase(selected, now)}
                busyBookingId={busyBookingId}
                error={rosterError}
                now={now}
                onMark={(row, attended) => void mark(row, attended)}
                // Hold this session open: one that ends mid-search would
                // otherwise give way to the next, and the search with it.
                onAdding={() => setPickedKey(selectedKey)}
                onAdded={() => {
                  setRosterError(null);
                  void load({ quiet: true });
                  refreshAttention();
                }}
                onNoShow={(row) => {
                  setRosterError(null);
                  setNoShowFor({ bookingId: row.booking_id, name: row.name });
                }}
              />
            )}
          </div>
        )}
        <NoShowDialog
          audience={audience}
          target={noShowFor}
          onClose={() => setNoShowFor(null)}
          onMarked={(t) => {
            setNoShowFor(null);
            showMarked(t.bookingId, "no_show");
            setAnnounced(`${t.name} is marked as a no-show.`);
          }}
          onRefused={() => void load({ quiet: true })}
        />
        <p role="status" className="sr-only">
          {announced}
        </p>
      </div>
    </div>
  );
}

function ViewSwitch({
  view,
  onChange,
  sessionCount,
}: {
  view: View;
  onChange: (v: View) => void;
  sessionCount: number | null;
}) {
  const tabs: { value: View; label: string; icon: typeof ScanLine; count?: number | null }[] = [
    { value: "scan", label: "Scan", icon: ScanLine },
    { value: "rosters", label: "Rosters", icon: Users, count: sessionCount },
  ];
  return (
    <div
      role="tablist"
      aria-label="Attendance view"
      className="inline-flex rounded-lg border border-border bg-card p-1 shadow-soft"
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = view === "scan" ? "rosters" : "scan";
        onChange(next);
        document.getElementById(`check-in-tab-${next}`)?.focus();
      }}
    >
      {tabs.map((t) => {
        const active = t.value === view;
        const Icon = t.icon;
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            id={`check-in-tab-${t.value}`}
            aria-selected={active}
            aria-controls={`check-in-panel-${t.value}`}
            tabIndex={active ? 0 : -1}
            data-testid={`check-in-view-${t.value}`}
            onClick={() => onChange(t.value)}
            className={`flex min-h-[44px] items-center lg:min-h-10 gap-2 rounded-md px-4 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
              active ? "bg-accent text-white" : "text-muted hover:text-ink"
            }`}
          >
            <Icon className="h-4 w-4" />
            {t.label}
            {t.count != null && (
              <span
                className={`rounded-full px-1.5 text-xs tabular-nums ${
                  active ? "bg-white/20 text-white" : "bg-warm text-ink"
                }`}
              >
                {t.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function ResultBanner({
  banner,
  scanning,
  onOpenRoster,
}: {
  banner: Banner | null;
  scanning: boolean;
  onOpenRoster?: () => void;
}) {
  const tone = banner?.tone;
  const styles =
    tone === "success"
      ? "border-sage/40 bg-sage/10 text-sage"
      : tone === "info"
        ? "border-accent/30 bg-accent/5 text-accent"
        : tone === "error"
          ? "border-error/40 bg-error/10 text-error"
          : "border-border bg-card text-muted";
  const Icon = tone === "success" ? CheckCircle2 : tone === "info" ? Info : tone === "error" ? AlertCircle : QrCode;
  // The live region stays mounted so screen readers announce each result; the
  // inner block is keyed per result so the same outcome twice still reads as new.
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="check-in-result"
      data-outcome={banner?.outcome ?? "none"}
      className={`min-h-[88px] rounded-xl border p-4 shadow-soft sm:p-5 ${styles}`}
    >
      {/* Wraps: on a phone Open roster drops under the words rather than squeeze them. */}
      <div key={banner?.at ?? 0} className="flex flex-wrap items-center gap-4 animate-fade-in">
        {scanning ? (
          <Loader2 className="h-8 w-8 shrink-0 animate-spin text-muted" />
        ) : (
          <Icon className="h-8 w-8 shrink-0" />
        )}
        <div className="min-w-0 flex-1 basis-56">
          {banner ? (
            <>
              <p className="text-lg font-semibold break-words">{banner.title}</p>
              <p className="mt-0.5 text-sm break-words text-ink/80">{banner.detail}</p>
            </>
          ) : (
            <p className="text-base">{scanning ? "Checking…" : "Ready. Scan a QR code or type a booking code."}</p>
          )}
        </div>
        {onOpenRoster && !scanning && (
          <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={onOpenRoster}>
            Open roster <ArrowRight className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}

/** The session members are arriving for, under the code box: how full the door is, one tap from its roster. */
function AtTheDoor({ session, now, onOpen }: { session: CheckInSession; now: Date; onOpen: () => void }) {
  const timezone = useStudioZone();
  const phase = PHASE_BADGE[sessionPhase(session, now)];
  const attended = attendedCount(session);
  return (
    <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5" aria-label="At the door now">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">At the door</h2>
        <Badge tone={phase.tone}>{phase.label}</Badge>
      </div>
      <p className="truncate font-medium text-ink">{session.name}</p>
      <p className="truncate text-xs text-muted">
        {sessionLine(timezone, session)}
        {session.instructor ? ` · ${session.instructor.name}` : ""}
      </p>
      <Progress attended={attended} total={session.roster.length} className="mt-3" />
      <Button type="button" variant="ghost" size="sm" className="mt-3 -ml-2" onClick={onOpen}>
        Open roster <ArrowRight className="h-4 w-4" />
      </Button>
    </section>
  );
}

/**
 * Today's sessions as one line each, in start order, with a "now" line
 * between the ones that have started and the ones still to come. A phone
 * swipes through them in one strip so the roster sits right under it.
 */
function SessionRail({
  day,
  sessions,
  selectedKey,
  now,
  onPick,
  otherDay,
  visible,
}: {
  otherDay: boolean;
  /** Whether Rosters is the view up: hidden, the strip has no width to scroll in. */
  visible: boolean;
  day: CheckInDay | null;
  sessions: CheckInSession[];
  selectedKey: string | null;
  now: Date;
  onPick: (key: string) => void;
}) {
  const nowAt = nowLineIndex(sessions, now);
  // A location on every line only says something when the day spans more than one.
  const manyLocations = new Set(sessions.map((s) => s.location?.id ?? "")).size > 1;

  // On a phone the picked session can sit past the edge of the strip. Only the
  // strip scrolls: `scrollIntoView` would move the page as well.
  const strip = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const row = strip.current;
    const picked = row?.querySelector("[aria-current=true]");
    if (row && picked && row.scrollWidth > row.clientWidth) {
      row.scrollLeft += picked.getBoundingClientRect().left - row.getBoundingClientRect().left - 16;
    }
  }, [selectedKey, visible]);

  return (
    <nav
      aria-label={otherDay ? "That day's sessions" : "Today's sessions"}
      className="min-w-0 md:sticky md:top-4 md:rounded-xl md:border md:border-border md:bg-card md:shadow-soft"
    >
      <div className="mb-2 md:mb-0 md:px-4 md:pb-2.5 md:pt-4">
        <h2 className="text-[15px] font-bold tracking-normal text-ink">
          {day ? `${otherDay ? "" : "Today, "}${formatPlainDay(day.date)}` : otherDay ? "Sessions" : "Today"}
        </h2>
        {day && (
          <p className="mt-1 text-sm text-muted">Attendance opens {day.opens_minutes_before} min before each start.</p>
        )}
      </div>
      <ul
        ref={strip}
        className="-mx-4 flex snap-x scroll-px-4 gap-2 overflow-x-auto px-4 py-1 md:mx-0 md:block md:max-h-[calc(100vh-14rem)] md:snap-none md:space-y-0.5 md:overflow-y-auto md:p-1.5 md:pt-0"
      >
        {sessions.map((s, i) => {
          const key = sessionKey(s);
          return (
            <SessionRailItem
              key={key}
              session={s}
              phase={sessionPhase(s, now)}
              active={key === selectedKey}
              showLocation={manyLocations}
              now={now}
              nowLine={i === nowAt ? now : null}
              onPick={() => onPick(key)}
            />
          );
        })}
        {nowAt === sessions.length && <NowLine now={now} />}
      </ul>
    </nav>
  );
}

function NowLine({ now }: { now: Date }) {
  const timezone = useStudioZone();
  return (
    <li role="presentation" className="hidden items-center gap-2 px-2 py-1 md:flex" data-testid="check-in-now-line">
      <span className="text-xs font-bold text-error tabular-nums">
        Now {formatTime(timezone, now.toISOString())}
      </span>
      <span className="h-px flex-1 bg-error/50" />
    </li>
  );
}

function SessionRailItem({
  session: s,
  phase,
  active,
  showLocation,
  now,
  nowLine,
  onPick,
}: {
  session: CheckInSession;
  phase: SessionPhase;
  active: boolean;
  showLocation: boolean;
  now: Date;
  nowLine: Date | null;
  onPick: () => void;
}) {
  const timezone = useStudioZone();
  const attended = attendedCount(s);
  const total = s.roster.length;
  const notMarked = notMarkedCount(s, now);
  const waiting = s.waitlist?.length ?? 0;
  const live = phase === "open" || phase === "ongoing";
  const meta = [s.instructor?.name, showLocation ? s.location?.name : null].filter(Boolean).join(" · ");
  return (
    <>
      {nowLine && <NowLine now={nowLine} />}
      <li className="max-w-[72%] shrink-0 snap-start md:max-w-none">
        {/* A phone's strip puts the count beside the time, over the name; the list keeps it at the right. */}
        <button
          type="button"
          onClick={onPick}
          aria-pressed={active}
          aria-current={active ? "true" : undefined}
          data-testid="check-in-session"
          data-session-id={s.id}
          className={cn(
            "relative grid h-full min-h-[56px] w-full grid-cols-[auto_minmax(0,1fr)] content-center gap-x-2 rounded-lg border px-3.5 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-0 md:grid-cols-[62px_minmax(0,1fr)_auto] md:content-start md:border-transparent md:px-2.5 md:py-2.5",
            active
              ? "border-accent bg-accent/10 font-bold text-accent md:border-transparent"
              : "border-border bg-card font-semibold text-ink hover:bg-paper md:border-transparent",
          )}
        >
          <span className="tabular-nums">{formatTime(timezone, s.starts_at)}</span>
          <span className="col-span-2 row-start-2 min-w-0 md:col-span-1 md:col-start-2 md:row-start-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate">{s.name}</span>
              {s.kind === "pt" && (
                <Badge tone="accent" className="px-1.5 py-0 text-[11px]">
                  Private
                </Badge>
              )}
            </span>
            {meta && <span className="hidden truncate font-normal text-muted md:block">{meta}</span>}
            {notMarked > 0 && (
              <span className="block whitespace-nowrap font-semibold text-warning-ink">
                {notMarked} of {total} not marked
              </span>
            )}
            {total === 0 && <span className="hidden font-normal text-muted md:block">No bookings</span>}
            {live && <span className="sr-only">{PHASE_BADGE[phase].label}</span>}
          </span>
          <span className="whitespace-nowrap tabular-nums md:text-right">
            {total === 0 ? (
              <span className="font-normal text-muted md:hidden">No bookings</span>
            ) : (
              <span className={attended === total ? "text-sage" : undefined}>
                <span aria-hidden>
                  {attended}/{total}
                </span>
                <span className="sr-only">
                  {attended} of {total} attended
                </span>
              </span>
            )}
            {waiting > 0 && (
              <span className="ml-1.5 text-xs font-semibold text-warning-ink md:ml-0 md:block">+{waiting} wait</span>
            )}
          </span>
        </button>
      </li>
    </>
  );
}

