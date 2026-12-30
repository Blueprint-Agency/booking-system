"use client";

import { useState } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { PRESETS } from "@/components/date-range-filter";
import { Input, Select } from "@/components/ui";
import { dropDrafts, noDrafts, shownDay, typeDay } from "@/lib/date-range-draft";
import { presetRange, sameRange, type DateRange } from "@/lib/date-range";
import { spanOf } from "@/lib/finance-view";
import { EARLIEST_DATE, LATEST_DATE } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";

const CUSTOM = "custom";

/**
 * The period every tab of Finance reads: `DateRangeFilter`'s presets, and dates
 * of the admin's own, in one control that fits a page header. Each preset says
 * the dates it means today.
 */
export function PeriodSelect({ value, onChange }: { value: DateRange; onChange: (r: DateRange) => void }) {
  const timezone = useStudioZone();
  const today = localDay(timezone);
  const matches = PRESETS.filter((p) => sameRange(presetRange(timezone, p.key), value));
  // On the 1st, "Today" and "This month" are the same dates: it reads as the one
  // picked, and before any was as the month the page opens on.
  const [picked, setPicked] = useState<string>("month");
  const preset = matches.find((p) => p.key === picked) ?? matches[0];
  const custom = picked === CUSTOM || !preset;
  const [drafts, setDrafts] = useState(() => noDrafts(value));

  const labelled = (label: string, range: DateRange) => {
    const span = spanOf(range, today);
    return span ? `${label} (${span})` : label;
  };

  function endpoint(which: "from" | "to", label: string) {
    return (
      <Input
        type="date"
        aria-label={label}
        min={EARLIEST_DATE}
        max={LATEST_DATE}
        value={shownDay(value, drafts, which)}
        onChange={(e) => {
          const step = typeDay(value, drafts, which, e.target.value);
          setDrafts(step.drafts);
          if (step.commit) onChange(step.commit);
        }}
        onBlur={() => setDrafts(dropDrafts(value))}
        className="min-w-0 flex-1 sm:w-auto sm:flex-none"
      />
    );
  }

  return (
    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
      <Select
        aria-label="Period"
        value={custom ? CUSTOM : preset.key}
        onChange={(e) => {
          const next = PRESETS.find((p) => p.key === e.target.value);
          setPicked(next?.key ?? CUSTOM);
          setDrafts(dropDrafts(value));
          if (next) onChange(presetRange(timezone, next.key));
        }}
        className="font-medium sm:w-auto"
      >
        {PRESETS.map((p) => (
          <option key={p.key} value={p.key}>
            {labelled(p.label, presetRange(timezone, p.key))}
          </option>
        ))}
        <option value={CUSTOM}>Custom dates</option>
      </Select>
      {custom && (
        <div className="flex w-full items-center gap-2 sm:w-auto">
          {endpoint("from", "From date")}
          <span className="shrink-0 text-sm text-muted">to</span>
          {endpoint("to", "To date")}
        </div>
      )}
    </div>
  );
}
