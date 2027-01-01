"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  AlertCircle,
  ArrowLeft,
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
} from "lucide-react";
import { AttendanceTable } from "@/components/attendance/attendance-table";
import { Badge, Button, EmptyState, Input, Label } from "@/components/ui";
import { DayStepper } from "@/components/check-in/day-stepper";
import { QrScanner } from "@/components/check-in/qr-scanner";
import { SessionStrip } from "@/components/check-in/session-strip";
import { WaitingLine } from "@/components/check-in/waiting-line";
import { ApiError } from "@/lib/api";
import type { AttendanceTable as AttendanceTableData } from "@/lib/attendance-table";
import {
  checkInBase,
  checkInErrorMessage,
  createScanGate,
  deskHref,
  expectedCount,
  isScanView,
  notMarkedTitle,
  parseDeskParams,
  pickActiveSession,
  scanDetail,
  sessionKey,
  sessionPhase,
  sessionPlace,
  type CheckInAudience,
  type CheckInDay,
  type DeskParams,
  type CheckInSession,
  type ScanResult,
  type SessionPhase,
} from "@/lib/check-in";
import { offersAddMember } from "@/lib/class-seats";
import { formatTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { localDay } from "@/lib/local-day";
import { useQuietRefresh } from "@/lib/use-quiet-refresh";
import { useWorkspace } from "@/lib/workspace-context";
import { useAttention } from "@/components/attention/attention-provider";

/**
 * The Attendance page — one component for both audiences. The admin's
 * sees every session of the day at the workspace switcher's location; the
 * instructor's the sessions they teach. The day is today unless another
 * is picked in the header or named by a link. That difference is the backend's
 * (the instructor mount refuses anyone else's booking), so here `audience`
 * only picks the endpoint and whether a member's name opens their profile.
 *
 * It opens on the **list**: the day's sessions in a strip and the picked one's
 * attendance table under it, to change a booking's status by hand, or to add
 * someone who came to a class without booking, on the day or after it.
 * **Scan QR** opens the scan screen over it (`?view=scan`): the camera stays
 * armed, the code box is the fallback, and the banner says what the last scan
 * did in the server's own words. Both stay mounted, so a scan's roster and a
 * half-typed search survive a switch; only the camera closes while the list is
 * up (it re-opens itself on the way back).
 */

/** The clock that moves "ongoing" / "next" along without a reload. */
const CLOCK_TICK_MS = 30_000;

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
 * The page reads `?date=&session=&view=` (see `parseDeskParams`), so it sits
 * under a Suspense boundary. It starts afresh when the link names another day
 * or session, and not when only the screen changes.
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
  const scan = isScanView(search);
  const title = useRef<HTMLHeadingElement>(null);
  const scanButton = useRef<HTMLButtonElement>(null);
  /** The scan screen was opened from the list, so the browser's Back leads there too. */
  const openedHere = useRef(false);

  const at = (view: { scan: boolean }) => deskHref(`/${audience}/check-in`, { ...params, ...view });
  const openScan = () => {
    openedHere.current = true;
    window.history.pushState(null, "", at({ scan: true }));
  };
  const openList = () => {
    if (openedHere.current) window.history.back();
    else window.history.replaceState(null, "", at({ scan: false }));
  };

  // What was pressed is gone with its screen, so focus goes to the new one.
  const shownScan = useRef(scan);
  useEffect(() => {
    if (shownScan.current === scan) return;
    shownScan.current = scan;
    if (scan) title.current?.focus();
    else {
      openedHere.current = false;
      scanButton.current?.focus();
    }
  }, [scan]);

  return (
    <div>
      {scan && (
        <button
          type="button"
          onClick={openList}
          data-testid="check-in-back"
          className="-ml-1 mb-1 inline-flex min-h-[44px] items-center gap-1 rounded-sm px-1 text-sm text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ArrowLeft aria-hidden className="h-3.5 w-3.5" /> Back to attendance
        </button>
      )}
      {/* Outside the keyed desk: a date typed a digit at a time keeps its focus as the day under it changes. */}
      <header className="mb-3.5 flex flex-wrap items-center gap-x-5 gap-y-2.5">
        <h1 ref={title} tabIndex={-1} className="text-xl font-semibold text-ink outline-none sm:text-2xl">
          {scan ? "Scan QR" : "Attendance"}
        </h1>
        {!scan && (
          <>
            <DayStepper audience={audience} date={params.date} />
            <Button
              ref={scanButton}
              type="button"
              className="ml-auto h-[44px] font-semibold lg:h-10"
              onClick={openScan}
              data-testid="check-in-scan-open"
            >
              <ScanLine aria-hidden className="h-4 w-4" /> Scan QR
            </Button>
          </>
        )}
      </header>
      <Desk
        key={`${params.date} ${params.session}`}
        audience={audience}
        params={params}
        view={scan ? "scan" : "list"}
        onOpenList={openList}
      />
    </div>
  );
}

function Desk({
  audience,
  params,
  view,
  onOpenList,
}: {
  audience: CheckInAudience;
  params: DeskParams;
  view: "scan" | "list";
  onOpenList: () => void;
}) {
  const { api, accessibleLocations, activeLocationId, may } = useWorkspace();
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

  const what = otherDay ? "that day's sessions" : "today's sessions";
  const [day, setDay] = useState<CheckInDay | null>(null);
  const [loading, setLoading] = useState(true);
  /** The last read failed: nothing to show, or what shows may be out of date. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [pickedKey, setPickedKey] = useState<string | null>(linkSession);
  const [now, setNow] = useState(() => new Date());

  const [code, setCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const scanningRef = useRef(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const gateRef = useRef(createScanGate());
  const codeRef = useRef<HTMLInputElement>(null);

  // The latest request wins: a slow answer for the old location must not
  // overwrite the new one. `loading` is raised by whoever asks for a visible
  // reload (the Refresh button), never from inside here.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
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
      setLoadFailed(false);
    } catch {
      // What was read before stays on screen, and the page says it may be old.
      if (seq === loadSeq.current) setLoadFailed(true);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [api, base, locationId, otherDay, linkDate]);

  // Read now, in a timer callback so this effect itself sets no state. Then
  // every minute, and when staff come back to the tab: another desk, or a
  // member's own cancel, changes the list too.
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(first);
  }, [load]);
  useQuietRefresh(load);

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
  // What the list shows: whatever was picked (or last scanned), else the current one.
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
        void load();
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

  /** Draw the table a change answered with at once, then read the day again behind it. */
  function showTable(key: string, attendance: AttendanceTableData) {
    setDay((prev) =>
      prev && { ...prev, sessions: prev.sessions.map((s) => (sessionKey(s) === key ? { ...s, attendance } : s)) },
    );
    void load();
    refreshAttention();
  }

  // What a row may be changed to turns on attendance opening and on the start:
  // read again as the picked session passes either, not up to a minute later.
  const selectedPhase = selected && `${selectedKey} ${sessionPhase(selected, now)}`;
  const phaseRead = useRef(selectedPhase);
  useEffect(() => {
    const before = phaseRead.current;
    phaseRead.current = selectedPhase;
    if (before && selectedPhase && before !== selectedPhase && before.split(" ")[0] === selectedPhase.split(" ")[0]) {
      void load();
    }
  }, [selectedPhase, load]);

  const reload = () => {
    setLoading(true);
    void load();
  };

  // The list reads itself again each minute; this is for whoever can't wait.
  const refreshButton = (
    <Button
      type="button"
      variant="ghost"
      className="h-[44px] w-[44px] px-0 text-muted lg:h-10 lg:w-10"
      onClick={reload}
      disabled={loading}
      aria-label={`Refresh ${what}`}
      title="Refresh"
    >
      <RefreshCw aria-hidden className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
    </Button>
  );

  const openRoster = (key: string) => {
    setPickedKey(key);
    onOpenList();
  };

  return (
    <div>
      <div hidden={view !== "scan"} data-testid="check-in-scan">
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
              {/* Unmounted while the list is up, so a hidden camera never checks anyone in unseen. */}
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

      <div hidden={view !== "list"} data-testid="check-in-list">
        {loadFailed && day && (
          <p role="status" className="mb-3 text-sm text-warning-ink">
            Couldn&apos;t refresh, so this may be out of date. Check the connection, then refresh.
          </p>
        )}
        {loading && !day ? (
          <div className="flex h-40 items-center justify-center gap-2 rounded-xl border border-border bg-card text-sm text-muted shadow-soft">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading {what}…
          </div>
        ) : loadFailed && !day ? (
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
            cta={refreshButton}
          />
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <SessionStrip
                visible={view === "list"}
                label={otherDay ? "That day's sessions" : "Today's sessions"}
                sessions={sessions}
                selectedKey={selectedKey}
                now={now}
                onPick={setPickedKey}
              />
              {refreshButton}
            </div>
            {selected && selectedKey && (
              <AttendanceTable
                key={selectedKey}
                role={audience}
                session={{
                  kind: selected.kind,
                  id: selected.id,
                  name: selected.name,
                  starts_at: selected.starts_at,
                  ends_at: selected.ends_at,
                  instructor: selected.instructor?.name ?? null,
                  place: sessionPlace(selected, { manyLocations }),
                  // The desk lists no cancelled session.
                  cancelled: false,
                }}
                table={selected.attendance}
                canAdd={offersAddMember({
                  kind: selected.kind,
                  cancelled: false,
                  managesRosters: may("manage_rosters"),
                })}
                profileInNewTab
                // Hold this session open: one that ends mid-search would
                // otherwise give way to the next, and the search with it.
                onAdding={() => setPickedKey(selectedKey)}
                onAdded={() => {
                  void load();
                  refreshAttention();
                }}
                onChanged={(table) => {
                  setPickedKey(selectedKey);
                  showTable(selectedKey, table);
                }}
                onRefused={() => void load()}
              >
                <WaitingLine audience={audience} session={selected} />
              </AttendanceTable>
            )}
          </div>
        )}
      </div>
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
      <Progress attended={session.attendance.totals.attended} total={expectedCount(session)} />
      <Button type="button" variant="ghost" size="sm" className="mt-3 -ml-2" onClick={onOpen}>
        Open roster <ArrowRight className="h-4 w-4" />
      </Button>
    </section>
  );
}

/** How many of those expected have attended. */
function Progress({ attended, total }: { attended: number; total: number }) {
  const pct = total === 0 ? 0 : Math.round((attended / total) * 100);
  return (
    <div className="mt-3">
      <div className="mb-1 whitespace-nowrap text-xs text-muted">
        <span className="font-semibold tabular-nums text-ink">{attended}</span> of{" "}
        <span className="tabular-nums">{total}</span> attended
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-warm" aria-hidden="true">
        <div className="h-full rounded-full bg-sage transition-[width]" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

