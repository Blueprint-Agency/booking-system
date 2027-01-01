"use client";
import type { KeyboardEvent, ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface UnderlineTabsProps<T extends string> {
  /** What the tabs switch between, for a screen reader. */
  label: string;
  /** Prefix of the tab and panel ids; see `tabProps`. */
  id: string;
  tabs: {
    value: T;
    label: string;
    count?: number;
    /** In place of a count, where the number is something to act on. */
    badge?: ReactNode;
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
 * Tabs along the top of a card, each with a panel beneath (`tabPanelProps`).
 * `Tabs` is the pill switch that stands on its own. One Tab stop: the arrow keys, Home and End move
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
        "no-scrollbar flex gap-6 overflow-x-auto border-b border-border",
        onPage ? "max-md:-mx-4 max-md:px-4" : "px-4 sm:px-5",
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
              "inline-flex min-h-[48px] shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
              active ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {t.label}
            {t.badge}
            {!!t.count && (
              <span className="rounded-full bg-warm px-1.5 py-0.5 text-label font-medium tabular-nums text-muted">{t.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
