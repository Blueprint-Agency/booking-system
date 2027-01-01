"use client";

import { useState } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { CHIP_ROW, FilterChip } from "@/components/ui/filter-chips";
import { cn } from "@/lib/utils";
import { dropDrafts, noDrafts, shownDay, typeDay } from "@/lib/date-range-draft";
import { presetRange, sameRange, type DateRange, type PresetKey } from "@/lib/date-range";
import { EARLIEST_DATE, LATEST_DATE } from "@/lib/formatters";

/**
 * Preset + custom date-range filter, shared by the admin and instructor payroll
 * pages. Range is held as YYYY-MM-DD strings (what <input type="date"> speaks);
 * `null` means "all time". Every preset ("Today", "This week") is read on the
 * studio's clock, not the browser's, and `rangeToParams()` (`lib/date-range.ts`)
 * turns the days into the studio's midnights the API expects.
 */

export const PRESETS: { key: PresetKey; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "week", label: "This week" },
  { key: "7d", label: "Last 7 days" },
  { key: "14d", label: "Last 14 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "month", label: "This month" },
  { key: "lastmonth", label: "Last month" },
  { key: "year", label: "This year" },
  { key: "all", label: "All time" },
];

export function DateRangeFilter({
  value,
  onChange,
}: {
  value: DateRange;
  onChange: (r: DateRange) => void;
}) {
  const timezone = useStudioZone();
  // Derived, not stored — no preset/custom state to drift out of sync.
  const activeKey = PRESETS.find((p) => sameRange(presetRange(timezone, p.key), value))?.key;
  const isCustom = !activeKey;

  // The date inputs are disclosed, not permanent: showing two empty dd/mm/yyyy
  // fields under an active preset reads as unfilled required fields. Picking a
  // preset closes them again, so this can't drift out of sync with `value`.
  const [customOpen, setCustomOpen] = useState(isCustom);
  const showDates = isCustom || customOpen;

  // What is typed is shown as a draft and reaches the filter only once it is a
  // day it may filter by: a controlled input handed the old value back after
  // each key would wipe a year being typed (0002, 0020, 0202, 2025).
  const [drafts, setDrafts] = useState(() => noDrafts(value));
  function setEndpoint(which: "from" | "to", typed: string) {
    const step = typeDay(value, drafts, which, typed);
    setDrafts(step.drafts);
    if (step.commit) onChange(step.commit);
  }

  return (
    <div className="space-y-2">
      <span className="block text-xs font-medium text-muted">Period</span>
      {/* One row that scrolls sideways on a phone: ten chips wrapped took a third of the screen. */}
      <div className={cn(CHIP_ROW, "md:flex-wrap")}>
        {PRESETS.map((p) => (
          <FilterChip
            key={p.key}
            pressed={activeKey === p.key}
            onClick={() => {
              setCustomOpen(false);
              setDrafts(dropDrafts(value));
              onChange(presetRange(timezone, p.key));
            }}
          >
            {p.label}
          </FilterChip>
        ))}
        <FilterChip pressed={isCustom} aria-expanded={showDates} onClick={() => setCustomOpen(true)}>
          Custom
        </FilterChip>
      </div>
      {showDates && (
        // On a phone the two dates share the row equally; a date input's
        // intrinsic width would otherwise push the second one off the edge.
        <div className="flex items-center gap-2 pt-0.5">
          <input
            type="date"
            aria-label="From date"
            min={EARLIEST_DATE}
            max={LATEST_DATE}
            value={shownDay(value, drafts, "from")}
            onChange={(e) => setEndpoint("from", e.target.value)}
            onBlur={() => setDrafts(dropDrafts(value))}
            className="h-11 min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:flex-none md:h-10"
          />
          <span className="shrink-0 text-xs text-muted">to</span>
          <input
            type="date"
            aria-label="To date"
            min={EARLIEST_DATE}
            max={LATEST_DATE}
            value={shownDay(value, drafts, "to")}
            onChange={(e) => setEndpoint("to", e.target.value)}
            onBlur={() => setDrafts(dropDrafts(value))}
            className="h-11 min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:flex-none md:h-10"
          />
        </div>
      )}
    </div>
  );
}
