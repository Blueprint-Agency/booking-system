"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { presetRange, sameRange, type DateRange } from "@/lib/date-range";
import { EARLIEST_DATE, LATEST_DATE } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { monthOf, periodLabel, periodOf, PERIODS, spanOf, stepMonth } from "@/lib/period";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { Input } from "./input";

const PART =
  "inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent disabled:opacity-40";

/**
 * The period a page is about: a month at a time with the arrows, or from the
 * menu another period by name or dates of the reader's own. `null` is All time.
 */
export function PeriodControl({ value, onChange }: { value: DateRange; onChange: (range: DateRange) => void }) {
  const timezone = useStudioZone();
  const today = localDay(timezone);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function choose(range: DateRange) {
    setOpen(false);
    trigger.current?.focus();
    if (!sameRange(range, value)) onChange(range);
  }

  const isMonth = monthOf(value, today) !== null;
  const chosen = periodOf(timezone, value)?.key;
  const { name, dates } = periodLabel(timezone, value, today);
  const step = (by: -1 | 1) => {
    const to = stepMonth(value, today, by);
    const Icon = by < 0 ? ChevronLeft : ChevronRight;
    return (
      <button
        type="button"
        disabled={!to}
        aria-label={by < 0 ? "Month before" : "Month after"}
        onClick={() => to && onChange(to)}
        className={cn(PART, "w-11 shrink-0 text-ink md:w-10", by < 0 ? "rounded-l-lg border-r" : "rounded-r-lg border-l", "border-border")}
      >
        <Icon aria-hidden className="h-4 w-4" />
      </button>
    );
  };

  return (
    <div ref={root} className="relative flex w-full items-center gap-3 md:w-auto">
      {/* On a phone its line is inside its 44px, as a field's is. */}
      <div className="flex min-h-11 w-full min-w-0 rounded-lg border border-border bg-card max-md:border-0 max-md:ring-1 max-md:ring-inset max-md:ring-border md:min-h-10 md:w-auto pointer-coarse:min-h-tap">
        {isMonth && step(-1)}
        <button
          ref={trigger}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={`Period: ${[name, dates].filter(Boolean).join(", ")}`}
          onClick={() => setOpen((o) => !o)}
          className={cn(PART, "min-w-0 flex-1 gap-1 px-2 text-sm font-semibold md:gap-2 md:px-3 text-ink md:min-w-44", !isMonth && "rounded-lg")}
        >
          <span className="min-w-0">
            <span className="block truncate">{name}</span>
            {/* Beside the control where there is room. */}
            {dates && <span className="block truncate text-xs font-normal text-muted md:hidden">{dates}</span>}
          </span>
          <ChevronDown aria-hidden className={cn("h-4 w-4 shrink-0 text-muted transition-transform motion-reduce:transition-none", open && "rotate-180")} />
        </button>
        {isMonth && step(1)}
      </div>
      {(isMonth || dates) && <span className="hidden whitespace-nowrap text-sm text-muted md:block">{spanOf(value, "")}</span>}
      {open && (
        <div
          id={menuId}
          role="dialog"
          aria-label="Period"
          className="absolute left-0 top-full z-30 mt-1.5 w-full rounded-lg border border-border bg-card p-3 shadow-modal md:w-80"
        >
          <div className="grid grid-cols-1 gap-1 min-[300px]:grid-cols-2">
            {PERIODS.map((p) => (
              <button
                key={p.key}
                type="button"
                aria-pressed={p.key === chosen}
                onClick={() => choose(presetRange(timezone, p.key))}
                className={cn(
                  "min-h-11 rounded-sm px-3 text-left text-sm font-medium hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-9",
                  p.key === chosen && "bg-accent/10 font-semibold text-accent hover:bg-accent/10",
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
          <CustomDates value={value} today={today} onChoose={choose} />
        </div>
      )}
    </div>
  );
}

function CustomDates({ value, today, onChoose }: { value: DateRange; today: string; onChoose: (range: DateRange) => void }) {
  const [from, setFrom] = useState(value?.from ?? today);
  const [to, setTo] = useState(value?.to ?? today);
  const field = "min-w-0 px-2";
  return (
    <form
      className="mt-3 border-t border-border pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        // The other way round is the same dates.
        onChoose(from <= to ? { from, to } : { from: to, to: from });
      }}
    >
      <p className="mb-2 text-xs font-medium text-muted">Custom dates</p>
      <div className="grid grid-cols-1 gap-2 min-[300px]:grid-cols-2">
        <Input type="date" required aria-label="From date" min={EARLIEST_DATE} max={LATEST_DATE} value={from} onChange={(e) => setFrom(e.target.value)} className={field} />
        <Input type="date" required aria-label="To date" min={EARLIEST_DATE} max={LATEST_DATE} value={to} onChange={(e) => setTo(e.target.value)} className={field} />
      </div>
      <Button type="submit" className="mt-2 w-full">
        Show these dates
      </Button>
    </form>
  );
}
