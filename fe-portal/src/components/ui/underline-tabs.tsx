"use client";
import type { KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

export interface UnderlineTabsProps<T extends string> {
  /** What the tabs switch between, for a screen reader. */
  label: string;
  /** Prefix of the tab and panel ids; see `tabProps`. */
  id: string;
  tabs: {
    value: T;
    label: string;
    /** How many it holds. Left out while that is not known, and when it could not be read: never 0 for either. */
    count?: number;
  }[];
  value: T;
  onChange: (value: T) => void;
  /** The tabs stand on the page and not along a card: their line runs to the edges of a phone's screen. */
  onPage?: boolean;
}

/** What ties a panel to its tab: spread on the element the tab shows. */
export function tabPanelProps(id: string, value: string) {
  return { role: "tabpanel", id: `${id}-panel-${value}`, "aria-labelledby": `${id}-tab-${value}` } as const;
}

/**
 * The parts of a page, or the stages of its list (Pending, Scheduled; Active,
 * Archived), where what can be done to a row changes with the stage. One row a
 * page, each tab with a panel beneath (`tabPanelProps`); what only narrows one
 * list is a `FilterSelect`. One Tab stop: the arrow keys, Home and End move
 * between them, as a screen reader user expects of a tab list.
 */
export function UnderlineTabs<T extends string>({ label, id, tabs, value, onChange, onPage }: UnderlineTabsProps<T>) {
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const at = tabs.findIndex((t) => t.value === value);
    const to =
      e.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : e.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    onChange(tabs[to].value);
    e.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[to]?.focus();
  }
  return (
    <div
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn(
        "no-scrollbar flex gap-5 overflow-x-auto border-b border-border md:gap-6",
        onPage ? "max-md:-mx-gutter max-md:px-gutter" : "px-4 sm:px-5",
      )}
    >
      {tabs.map((t) => {
        const active = t.value === value;
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            id={`${id}-tab-${t.value}`}
            aria-selected={active}
            aria-controls={active ? `${id}-panel-${t.value}` : undefined}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(t.value)}
            className={cn(
              "inline-flex min-h-11 md:min-h-[48px] shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
              active ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {t.label}
            {t.count !== undefined && <span className="font-medium tabular-nums text-muted">{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
