"use client";
// The Attendance page, for both audiences: a day's classes and private sessions
// as buttons, and the picked one's clients under them to mark. The admin's has
// every session at the workspace switcher's location, the instructor's the ones
// they teach; that difference is the backend's. It opens on the session on now,
// else the next, today unless another day is picked or named by a link.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowRight, Loader2 } from "lucide-react";
import { ClientList } from "@/components/attendance/client-list";
import { useAttention } from "@/components/attention/attention-provider";
import { useStudioZone } from "@/components/brand/brand-provider";
import { DayStepper } from "@/components/check-in/day-stepper";
import { ScanButton, ScanPanel } from "@/components/check-in/scan-panel";
import { SessionStrip } from "@/components/check-in/session-strip";
import { buttonStyles } from "@/components/ui/button";
import { Link } from "@/components/ui/link";
import { LoadFailure } from "@/components/ui/load-failure";
import { PageTitle } from "@/components/ui/page-header";
import type { AttendanceTable } from "@/lib/attendance-table";
import {
  checkInBase,
  parseDeskParams,
  pickActiveSession,
  sessionKey,
  type CheckInAudience,
  type CheckInDay,
  type DeskParams,
} from "@/lib/check-in";
import { offersAddMember } from "@/lib/class-seats";
import { localDay } from "@/lib/local-day";
import { useQuietRefresh } from "@/lib/use-quiet-refresh";
import { useScanPanel } from "@/lib/use-scan-panel";
import { useWorkspace } from "@/lib/workspace-context";

/** The clock that moves "on now" and "next" along without a reload. */
const CLOCK_TICK_MS = 30_000;

/** The page reads `?date=&session=&view=`, so it sits under a Suspense boundary. */
export function CheckInDesk({ audience }: { audience: CheckInAudience }) {
  return (
    <Suspense fallback={null}>
      <AttendancePage audience={audience} />
    </Suspense>
  );
}

function AttendancePage({ audience }: { audience: CheckInAudience }) {
  const params = parseDeskParams(useSearchParams());
  const scan = useScanPanel();
  return (
    <div>
      <header className="flex min-h-11 items-center justify-between gap-4 md:min-h-0">
        <PageTitle>Attendance</PageTitle>
        <ScanButton onClick={scan.openScan} />
      </header>
      {/* Outside the keyed day: a date typed a digit at a time keeps its focus as the day under it changes. */}
      <DayStepper audience={audience} date={params.date} />
      {/* It starts afresh when the link names another day or session, and not when Scan opens over it. */}
      <Day key={`${params.date} ${params.session}`} audience={audience} params={params} scan={scan} />
    </div>
  );
}

function Day({
  audience,
  params,
  scan,
}: {
  audience: CheckInAudience;
  params: DeskParams;
  scan: ReturnType<typeof useScanPanel>;
}) {
  const { api, accessibleLocations, activeLocationId, may } = useWorkspace();
  // A mark can finish a session the bell counts, so the bell is read again too.
  const { refresh: refreshAttention } = useAttention();
  const timezone = useStudioZone();
  const base = checkInBase(audience);

  // The admin's follows the workspace switcher's location (the one filter at
  // the top of the portal); an instructor's is already their own sessions.
  const locationId = audience === "admin" && accessibleLocations.length > 1 ? activeLocationId : null;
  const { date: linkDate, session: linkSession } = params;
  const otherDay = linkDate !== null && linkDate !== localDay(timezone);

  const [day, setDay] = useState<CheckInDay | null>(null);
  /** The last read failed: nothing to show, or what shows may be out of date. */
  const [failed, setFailed] = useState(false);
  const [pickedKey, setPickedKey] = useState<string | null>(linkSession);
  const [now, setNow] = useState(() => new Date());

  // The latest request wins: a slow answer for the old location must not
  // overwrite the new one.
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
      setFailed(false);
    } catch {
      // What was read before stays on screen, and the page says it may be old.
      if (seq === loadSeq.current) setFailed(true);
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
    () => [...(day?.sessions ?? [])].sort((a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime()),
    [day],
  );
  const has = (key: string) => sessions.some((s) => sessionKey(s) === key);
  // Whatever was picked, else the one running, else the next.
  const selectedKey = pickedKey && has(pickedKey) ? pickedKey : pickActiveSession(sessions, now);
  const selected = sessions.find((s) => sessionKey(s) === selectedKey) ?? null;

  // What a row may be changed to turns on attendance opening and on the start:
  // read again as the picked session passes either, not up to a minute later.
  const opened = selected && [selected.check_in_opens_at, selected.starts_at].filter((at) => new Date(at) <= now).length;
  const before = useRef({ selectedKey, opened });
  useEffect(() => {
    const was = before.current;
    before.current = { selectedKey, opened };
    if (was.selectedKey === selectedKey && was.opened !== null && was.opened !== opened) void load();
  }, [selectedKey, opened, load]);

  const reread = useCallback(() => {
    void load();
    refreshAttention();
  }, [load, refreshAttention]);

  /** Draw the list a change answered with at once, then read the day again behind it. */
  function showTable(key: string, attendance: AttendanceTable) {
    setDay((prev) => prev && { ...prev, sessions: prev.sessions.map((s) => (sessionKey(s) === key ? { ...s, attendance } : s)) });
    reread();
  }

  const detailsLabel = selected?.kind === "pt" ? "Session details" : "Class details";
  const classes = !day ? (
    failed ? (
      <LoadFailure what="the day’s classes" onRetry={load} className="mt-3 rounded-xl border border-border bg-card" />
    ) : (
      <p role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
        <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Loading classes…
      </p>
    )
  ) : (
    <>
      {failed && (
        <p role="status" className="flex flex-wrap items-center gap-x-2 text-sm text-warning-ink">
          Couldn&apos;t refresh. This may be out of date.
          <button
            type="button"
            onClick={() => void load()}
            className="min-h-[44px] rounded-sm px-1 font-semibold underline underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Try again
          </button>
        </p>
      )}
      {!selected || !selectedKey ? (
        <p className="mt-3 rounded-xl border border-border bg-card px-4 py-6 text-center text-sm text-muted md:py-12">
          {otherDay ? "No classes that day" : audience === "admin" ? "No classes today" : "You aren’t teaching today"}
        </p>
      ) : (
        <>
          <SessionStrip sessions={sessions} selectedKey={selectedKey} onPick={setPickedKey} label={otherDay ? "That day’s classes" : "Today’s classes"} />
          <div className="my-2 md:mb-4 md:mt-3">
            <Link
              href={`/${audience}/schedule/${selected.kind}/${selected.id}`}
              aria-label={`${detailsLabel} of ${selected.name}`}
              className={buttonStyles({ variant: "outline", size: "sm" })}
            >
              {detailsLabel}
              <ArrowRight aria-hidden className="h-4 w-4" />
            </Link>
          </div>
          {/* Worked on, a session stays: one that ends meanwhile would otherwise give way to the next. */}
          <div onPointerDownCapture={() => setPickedKey(selectedKey)} onKeyDownCapture={() => setPickedKey(selectedKey)}>
            <ClientList
              key={selectedKey}
              role={audience}
              session={{
                kind: selected.kind,
                id: selected.id,
                name: selected.name,
                starts_at: selected.starts_at,
                // A cancelled session is not listed.
                cancelled: false,
              }}
              table={selected.attendance}
              canAdd={offersAddMember({ kind: selected.kind, cancelled: false, managesRosters: may("manage_rosters") })}
              waiting={selected.waitlist?.map((w) => w.entry_id)}
              canWorkWaitlist={may("manage_rosters")}
              onChanged={(table) => showTable(selectedKey, table)}
              onStale={reread}
            />
          </div>
        </>
      )}
    </>
  );

  return (
    <>
      {classes}
      {/* In one place whether or not the classes have been read: drawn in each, it would start over as they
          arrive, and take a code half typed and the camera with it. */}
      {scan.open && (
        <ScanPanel
          role={audience}
          currentKey={selectedKey}
          pick={{
            has,
            show: (key) => {
              setPickedKey(key);
              scan.closeScan();
            },
          }}
          onScanned={reread}
          onClose={scan.closeScan}
        />
      )}
    </>
  );
}
