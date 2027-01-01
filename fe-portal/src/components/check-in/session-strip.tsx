"use client";
// The day's classes and private sessions over the client list, a button each in
// start order: "1:30pm Vinyasa". The row scrolls by itself when the day is
// longer than the screen.

import { useEffect, useRef } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { sessionKey, toldApartBy, type CheckInSession } from "@/lib/check-in";
import { formatTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";

export function SessionStrip({
  sessions,
  selectedKey,
  onPick,
  label,
}: {
  sessions: CheckInSession[];
  selectedKey: string;
  onPick: (key: string) => void;
  label: string;
}) {
  const timezone = useStudioZone();
  // The picked session can sit past the edge of the strip. Only the strip
  // scrolls: `scrollIntoView` would move the page as well.
  const strip = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const row = strip.current;
    const picked = row?.querySelector("[aria-pressed=true]");
    if (row && picked && row.scrollWidth > row.clientWidth) {
      row.scrollLeft += picked.getBoundingClientRect().left - row.getBoundingClientRect().left - 16;
    }
  }, [selectedKey]);

  return (
    <nav aria-label={label} className="min-w-0">
      <ul ref={strip} className="no-scrollbar -mx-4 flex snap-x scroll-px-4 gap-2 overflow-x-auto px-4 py-1 md:-mx-1 md:scroll-px-1 md:px-1">
        {sessions.map((s) => {
          const key = sessionKey(s);
          const active = key === selectedKey;
          const apart = toldApartBy(s, sessions);
          return (
            <li key={key} className="max-w-[85vw] shrink-0 snap-start sm:max-w-[320px]">
              <button
                type="button"
                onClick={() => onPick(key)}
                aria-pressed={active}
                data-testid="check-in-session"
                data-session-id={s.id}
                className={cn(
                  "flex min-h-11 w-full items-center gap-1.5 rounded-lg border px-3 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-10 md:text-sm",
                  active ? "border-accent bg-accent/[0.08] font-semibold text-accent" : "border-border bg-card font-medium text-ink hover:border-accent",
                )}
              >
                <span className="truncate">
                  {formatTime(timezone, s.starts_at)} {s.name}
                </span>
                {apart && <span className="truncate font-normal text-muted">{apart}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
