"use client";
// The day's classes and private sessions in one line over the attendance table,
// in start order, with a "now" mark between the ones that have started and the
// ones still to come. It scrolls by itself when the day is longer than the
// screen, so the table keeps the page's whole width.

import { useEffect, useRef } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import {
  expectedCount,
  notMarkedCount,
  nowLineIndex,
  sessionKey,
  sessionPhase,
  type CheckInDay,
  type CheckInSession,
} from "@/lib/check-in";
import { formatPlainDay, formatTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";

export function SessionStrip({
  day,
  sessions,
  selectedKey,
  now,
  onPick,
  otherDay,
  visible,
}: {
  day: CheckInDay | null;
  sessions: CheckInSession[];
  selectedKey: string | null;
  now: Date;
  onPick: (key: string) => void;
  otherDay: boolean;
  /** Whether Rosters is the view up: hidden, the strip has no width to scroll in. */
  visible: boolean;
}) {
  const nowAt = nowLineIndex(sessions, now);
  // A location on every card only says something when the day spans more than one.
  const manyLocations = new Set(sessions.map((s) => s.location?.id ?? "")).size > 1;

  // The picked session can sit past the edge of the strip. Only the strip
  // scrolls: `scrollIntoView` would move the page as well.
  const strip = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const row = strip.current;
    const picked = row?.querySelector("[aria-current=true]");
    if (row && picked && row.scrollWidth > row.clientWidth) {
      row.scrollLeft += picked.getBoundingClientRect().left - row.getBoundingClientRect().left - 16;
    }
  }, [selectedKey, visible]);

  return (
    <nav aria-label={otherDay ? "That day's sessions" : "Today's sessions"} className="min-w-0">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-4">
        <h2 className="text-[15px] font-bold tracking-normal text-ink">
          {day ? `${otherDay ? "" : "Today, "}${formatPlainDay(day.date)}` : otherDay ? "Sessions" : "Today"}
        </h2>
        {day && (
          <p className="text-sm text-muted">Attendance opens {day.opens_minutes_before} min before each start.</p>
        )}
      </div>
      <ul
        ref={strip}
        className="-mx-4 flex snap-x scroll-px-4 gap-2 overflow-x-auto px-4 py-1 [scrollbar-width:thin] sm:mx-0 sm:scroll-px-1 sm:px-1"
      >
        {sessions.map((s, i) => {
          const key = sessionKey(s);
          return (
            <SessionCard
              key={key}
              session={s}
              active={key === selectedKey}
              showLocation={manyLocations}
              now={now}
              nowLine={i === nowAt && !otherDay}
              onPick={() => onPick(key)}
            />
          );
        })}
        {nowAt === sessions.length && !otherDay && <NowLine now={now} />}
      </ul>
    </nav>
  );
}

function NowLine({ now }: { now: Date }) {
  const timezone = useStudioZone();
  return (
    <li role="presentation" className="flex shrink-0 flex-col items-center gap-1 px-1" data-testid="check-in-now-line">
      <span className="whitespace-nowrap text-xs font-bold tabular-nums text-error">
        Now {formatTime(timezone, now.toISOString())}
      </span>
      <span className="w-px flex-1 bg-error/50" />
    </li>
  );
}

function SessionCard({
  session: s,
  active,
  showLocation,
  now,
  nowLine,
  onPick,
}: {
  session: CheckInSession;
  active: boolean;
  showLocation: boolean;
  now: Date;
  nowLine: boolean;
  onPick: () => void;
}) {
  const timezone = useStudioZone();
  const attended = s.attendance.totals.attended;
  const expected = expectedCount(s);
  const notMarked = notMarkedCount(s, now);
  const waiting = s.waitlist?.length ?? 0;
  const phase = sessionPhase(s, now);
  const meta = [s.kind === "pt" ? "Private" : null, s.instructor?.name, showLocation ? s.location?.name : null]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      {nowLine && <NowLine now={now} />}
      <li className="w-[200px] shrink-0 snap-start">
        <button
          type="button"
          onClick={onPick}
          aria-pressed={active}
          aria-current={active ? "true" : undefined}
          data-testid="check-in-session"
          data-session-id={s.id}
          className={cn(
            // `relative` holds the words only a screen reader gets: loose, those of
            // a card past the strip's edge widen the whole page.
            "relative flex h-full min-h-[64px] w-full flex-col rounded-md border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
            active ? "border-accent bg-accent/10 text-accent" : "border-border bg-card text-ink hover:bg-paper",
          )}
        >
          <span className="flex w-full items-baseline justify-between gap-2 tabular-nums">
            <span className="font-semibold">{formatTime(timezone, s.starts_at)}</span>
            {expected > 0 ? (
              <span>
                <span aria-hidden>
                  {attended}/{expected}
                </span>
                <span className="sr-only">
                  {attended} of {expected} attended
                </span>
              </span>
            ) : (
              <span className="text-muted">No bookings</span>
            )}
          </span>
          <span className="w-full truncate text-[14px] font-semibold">{s.name}</span>
          {meta && <span className="w-full truncate text-muted">{meta}</span>}
          {notMarked > 0 && (
            <span className="font-semibold text-warning-ink">
              {notMarked} of {expected} not marked
            </span>
          )}
          {waiting > 0 && <span className="text-warning-ink">{waiting} waiting</span>}
          {(phase === "open" || phase === "ongoing") && (
            <span className="sr-only">{phase === "open" ? "Attendance open" : "Ongoing"}</span>
          )}
        </button>
      </li>
    </>
  );
}
