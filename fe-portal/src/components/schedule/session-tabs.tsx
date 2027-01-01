"use client";
// The page of a class or a private session, on the Admin's Schedule and the
// Instructor's alike: its name, one line of facts, then tabs. It opens on the
// roster, which is what staff come for.

import type { ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useStudioZone } from "@/components/brand/brand-provider";
import { StateBadge } from "@/components/schedule/event-detail";
import { tabPanelProps, UnderlineTabs } from "@/components/ui";
import { sessionPlace } from "@/lib/check-in";
import { formatShortDay, formatTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import type { EventState } from "@/types";

export function SessionHeader({
  title,
  badges,
  state,
  session,
  places,
  action,
}: {
  title: string;
  /** What kind it is, where the title does not say. */
  badges?: ReactNode;
  state: EventState;
  session: {
    starts_at: string;
    ends_at: string;
    instructor: { name: string } | null;
    location: { name: string } | null;
    room: { name: string } | null;
  };
  /** How full it is. */
  places: { text: string; over?: boolean };
  action?: ReactNode;
}) {
  const timezone = useStudioZone();
  const { accessibleLocations } = useWorkspace();
  const facts = [
    formatShortDay(timezone, session.starts_at),
    `${formatTime(timezone, session.starts_at)} to ${formatTime(timezone, session.ends_at)}`,
    session.instructor?.name,
    sessionPlace(session, { manyLocations: accessibleLocations.length > 1 }),
  ];
  return (
    <header className="mb-2 flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <h1 className="min-w-0 break-words text-xl font-semibold text-ink sm:text-2xl">{title}</h1>
          {badges}
          {/* To come is the ordinary case, and the date says it. */}
          {state !== "scheduled" && <StateBadge state={state} />}
        </div>
        <p className="mt-0.5 text-[14px] text-muted" data-testid="session-facts">
          {facts.filter(Boolean).join(", ")}.{" "}
          <strong className={cn("font-semibold", places.over ? "text-warning-ink" : "text-ink")}>{places.text}</strong>
        </p>
      </div>
      {action}
    </header>
  );
}

/**
 * The tabs, each with its panel. The open one is in the address (`?tab=`), so a
 * link can name it and a reload keeps it. Every panel stays mounted, so an edit
 * begun in one is still there after a look at another.
 */
export function SessionTabs<T extends string>({
  label,
  tabs,
}: {
  label: string;
  tabs: { value: T; label: string; panel: ReactNode }[];
}) {
  const asked = useSearchParams().get("tab");
  const value = tabs.find((t) => t.value === asked)?.value ?? tabs[0].value;

  function open(next: T) {
    const url = new URL(window.location.href);
    if (next === tabs[0].value) url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  }

  return (
    <>
      <UnderlineTabs id="session" label={label} tabs={tabs} value={value} onChange={open} className="px-0 sm:px-0" />
      {tabs.map((t) => (
        <div key={t.value} {...tabPanelProps("session", t.value)} hidden={t.value !== value} className="pt-3.5">
          {t.panel}
        </div>
      ))}
    </>
  );
}
