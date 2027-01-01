"use client";
// The day's classes and private sessions over the attendance table, a small
// card each in start order: "1:30pm Vinyasa", and under it what is left to do.
// The row scrolls by itself when the day is longer than the screen, so the
// table keeps the page's whole width.

import { useEffect, useRef } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { sessionCardLine, sessionCardPlace, sessionKey, type CheckInSession } from "@/lib/check-in";
import { formatTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";

export function SessionStrip({
  sessions,
  selectedKey,
  now,
  onPick,
  label,
  visible,
}: {
  sessions: CheckInSession[];
  selectedKey: string | null;
  now: Date;
  onPick: (key: string) => void;
  label: string;
  /** Whether the list is the screen up: hidden, the strip has no width to scroll in. */
  visible: boolean;
}) {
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
    <nav aria-label={label} className="min-w-0 flex-1">
      <ul ref={strip} className="-mx-1 flex snap-x scroll-px-1 gap-2 overflow-x-auto p-1 [scrollbar-width:thin]">
        {sessions.map((s) => {
          const key = sessionKey(s);
          return (
            <SessionCard
              key={key}
              session={s}
              place={sessionCardPlace(s, sessions)}
              active={key === selectedKey}
              now={now}
              onPick={() => onPick(key)}
            />
          );
        })}
      </ul>
    </nav>
  );
}

function SessionCard({
  session: s,
  place,
  active,
  now,
  onPick,
}: {
  session: CheckInSession;
  place: string | null;
  active: boolean;
  now: Date;
  onPick: () => void;
}) {
  const timezone = useStudioZone();
  const line = sessionCardLine(timezone, s, now);
  const title = `${formatTime(timezone, s.starts_at)} ${s.name}`;
  return (
    <li className="min-w-[158px] max-w-[240px] shrink-0 snap-start sm:min-w-[184px]">
      <button
        type="button"
        onClick={onPick}
        aria-pressed={active}
        aria-current={active ? "true" : undefined}
        // Who and where, also on a card that does not need to show it.
        title={[title, s.instructor?.name, s.room?.name, s.location?.name].filter(Boolean).join(", ")}
        data-testid="check-in-session"
        data-session-id={s.id}
        className={cn(
          "flex h-full min-h-[54px] w-full flex-col rounded-lg border px-3.5 py-2 text-left text-ink transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1",
          active ? "border-accent bg-accent/[0.07] shadow-[inset_0_0_0_1px_var(--color-accent)]" : "border-border bg-card hover:bg-paper",
        )}
      >
        <span className="w-full truncate text-[14px] font-semibold">{title}</span>
        <span className={cn("w-full truncate text-sm", line.todo ? "font-semibold text-warning-ink" : "text-muted")}>{line.text}</span>
        {place && <span className="w-full truncate text-sm text-muted">{place}</span>}
      </button>
    </li>
  );
}
