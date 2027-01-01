"use client";
// The controls around the timetable grid, shared by the Admin's Schedule and
// an Instructor's My schedule so the two pages are one page: the Add buttons
// that arm the grid; the filters over it; the toolbar (the arrows and Today, the
// views and, on a phone, the Filters button with its dialog); and the band that
// says the grid is waiting for a slot.

import { useId, useState } from "react";
import { ChevronLeft, ChevronRight, Filter as FilterIcon, Plus } from "lucide-react";
import { ActionsMenu, Button, Dialog, DialogFooter, FilterSelect, Label, Segments, SelectMenu } from "@/components/ui";
import { cn } from "@/lib/utils";
import { formatPlainDay } from "@/lib/formatters";
import type { ScheduleView } from "@/lib/schedule-grid";
import { addDays, addMonths } from "@/lib/studio-time";

/** The views, the same on every timetable: the three grids, then the List. */
const VIEWS: readonly { value: ScheduleView; label: string }[] = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "list", label: "List" },
];

/** The day, week or month the timetable shows, as its toolbar names it. */
export function gridHeading(view: ScheduleView, cursor: string, first: string, last: string): string {
  if (view === "day") return formatPlainDay(cursor, "EEEE, d MMM yyyy");
  if (view === "week") return `${formatPlainDay(first, "d MMM")} – ${formatPlainDay(last, "d MMM yyyy")}`;
  return formatPlainDay(cursor, "MMMM yyyy");
}

/** The day the timetable moves to: back or on one of its view (the list steps a month), or today. */
export function stepCursor(view: ScheduleView, cursor: string, today: string, dir: -1 | 0 | 1): string {
  if (dir === 0) return today;
  if (view === "day") return addDays(cursor, dir);
  if (view === "week") return addDays(cursor, 7 * dir);
  return addMonths(cursor, dir);
}

export interface AddKind<K extends string = string> {
  kind: K;
  /** What it adds: "Class". */
  label: string;
  /** What the button reads under 420px, where the label doesn't fit beside the page's name. */
  short?: string;
  /** Below `md` it is under the menu beside the buttons, so they stay on one row. */
  inMenu?: boolean;
  /** What is being placed, as the band over the grid says it: "class". */
  noun: string;
}

/**
 * The Add buttons: "Add class" and, on a phone, "+ Class". Picking one arms the
 * grid: slots light up on hover and the next click chooses when the thing goes.
 * Picking the armed one again disarms it.
 */
export function AddKindButtons<K extends string>({
  kinds,
  armed,
  onArm,
}: {
  kinds: readonly AddKind<K>[];
  armed: K | null;
  onArm: (kind: K | null) => void;
}) {
  const toggle = (kind: K) => onArm(armed === kind ? null : kind);
  const inMenu = kinds.filter((k) => k.inMenu);
  return (
    <>
      {kinds.map((k) => (
        <Button
          key={k.kind}
          variant={armed === k.kind ? "primary" : "secondary"}
          aria-pressed={armed === k.kind}
          onClick={() => toggle(k.kind)}
          className={cn("max-md:gap-1 max-md:px-2.5", k.inMenu && "max-md:hidden")}
        >
          <Plus aria-hidden className="h-4 w-4 md:hidden" />
          <span className="max-md:hidden">Add {k.noun}</span>
          {k.short ? (
            <>
              <span className="max-[419px]:hidden md:hidden">{k.label}</span>
              <span className="min-[420px]:hidden" aria-hidden>
                {k.short}
              </span>
              <span className="sr-only min-[420px]:hidden">{k.label}</span>
            </>
          ) : (
            <span className="md:hidden">{k.label}</span>
          )}
        </Button>
      ))}
      {inMenu.length > 0 && (
        <div className="md:hidden">
          <ActionsMenu
            label="More to add"
            triggerClassName="border border-border bg-card text-ink"
            actions={inMenu.map((k) => ({ key: k.kind, label: k.label, onSelect: () => toggle(k.kind) }))}
          />
        </div>
      )}
    </>
  );
}

function PrevTodayNext({ onStep }: { onStep: (dir: -1 | 0 | 1) => void }) {
  return (
    <div className="flex items-center gap-1 max-[259px]:gap-0">
      <Button variant="ghost" size="icon" aria-label="Previous" onClick={() => onStep(-1)}>
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <Button variant="secondary" size="sm" className="max-[259px]:px-1" onClick={() => onStep(0)}>
        Today
      </Button>
      <Button variant="ghost" size="icon" aria-label="Next" onClick={() => onStep(1)}>
        <ChevronRight className="h-4 w-4" />
      </Button>
    </div>
  );
}

function FiltersButton({
  open,
  active,
  onToggle,
}: {
  open: boolean;
  /** How many filters are narrowing the grid; 0 is none. */
  active: number;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        "ml-auto inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:ml-0 md:hidden",
        active > 0 ? "border-accent/40 bg-accent/10 text-accent" : "bg-card text-muted hover:text-ink",
      )}
      aria-expanded={open}
    >
      {/* The narrowest phones give the room to the word. */}
      <FilterIcon className="h-3.5 w-3.5 max-[360px]:hidden" />
      Filters
      {active > 0 && (
        <span className="rounded-full bg-accent px-1.5 py-0.5 text-label font-semibold text-white">
          {active}
          <span className="sr-only"> on</span>
        </span>
      )}
    </button>
  );
}

/**
 * What narrows the timetable, in one row over it, always in view. On a phone,
 * where the days need the room, they are behind the toolbar's Filters button.
 */
export function ScheduleFilters({
  filters,
  active,
  onClear,
}: {
  filters: readonly ScheduleFilter[];
  /** How many filters are narrowing the grid (`activeFilterCount`). */
  active: number;
  onClear: () => void;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2.5 max-md:hidden">
      {filters.map((f) => (
        <FilterSelect
          key={f.label}
          label={f.label}
          value={f.value}
          rest={f.options[0]?.val}
          onChange={f.onChange}
          options={f.options.map((o) => ({ value: o.val, label: o.label }))}
        />
      ))}
      {active > 0 && (
        <button
          type="button"
          onClick={onClear}
          className="min-h-9 rounded px-1 text-sm font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Clear filters
        </button>
      )}
    </div>
  );
}

/** The Type filter's choices, the same on every timetable. */
export const TYPE_FILTER_OPTIONS = [
  { val: "all", label: "All types" },
  { val: "class", label: "Class" },
  { val: "workshop", label: "Workshop" },
  { val: "pt", label: "Private" },
  { val: "corporate", label: "Corporate" },
];

export interface ScheduleFilter {
  label: string;
  value: string;
  /** The first narrows nothing, and says what the filter is of: "All types". */
  options: readonly { val: string; label: string }[];
  onChange: (value: string) => void;
}

/**
 * The toolbar over the grid: the arrows, Today and what is shown; then the
 * views, a second row on a phone with Filters beside them.
 */
export function ScheduleToolbar({
  view,
  heading,
  onStep,
  onView,
  filters,
  active,
  onClear,
}: {
  view: ScheduleView;
  heading: string;
  onStep: (dir: -1 | 0 | 1) => void;
  onView: (view: ScheduleView) => void;
  filters: readonly ScheduleFilter[];
  /** How many filters are narrowing the grid (`activeFilterCount`). */
  active: number;
  onClear: () => void;
}) {
  const [sheetOpen, setSheetOpen] = useState(false);
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-border p-3 max-sm:gap-x-2 max-sm:gap-y-1.5 max-sm:p-2 sm:flex-nowrap sm:p-4">
        <PrevTodayNext onStep={onStep} />

        {/* On a phone the date takes the row beside the arrows, on two lines
            where it must; the views and Filters drop under both. */}
        <div className="min-w-0 flex-1 text-base font-semibold text-ink max-sm:line-clamp-2 sm:truncate">
          {heading}
        </div>

        <div className="flex w-full items-center gap-2 max-[259px]:flex-wrap sm:w-auto">
          <Segments value={view} options={VIEWS} onChange={onView} />
          <FiltersButton open={sheetOpen} active={active} onToggle={() => setSheetOpen(true)} />
        </div>
      </div>

      <FiltersDialog
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        filters={filters}
        onClear={active > 0 ? onClear : null}
      />
    </>
  );
}

/** A phone's filters, one under another. Each pick applies at once, so closing loses nothing. */
function FiltersDialog({
  open,
  onClose,
  filters,
  onClear,
}: {
  open: boolean;
  onClose: () => void;
  filters: readonly ScheduleFilter[];
  onClear: (() => void) | null;
}) {
  const id = useId();
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Filters" dirty={false}>
      <div className="space-y-4">
        {filters.map((f, i) => (
          <div key={f.label} className="space-y-1.5">
            <Label htmlFor={`${id}-${i}`}>{f.label}</Label>
            <SelectMenu
              id={`${id}-${i}`}
              value={f.value}
              onChange={f.onChange}
              options={f.options.map((o) => ({ value: o.val, label: o.label }))}
            />
          </div>
        ))}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={!onClear} onClick={() => onClear?.()}>
          Clear
        </Button>
        <Button type="button" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The band under the toolbar while the grid is armed. */
export function PickSlotBanner({ what, onCancel }: { what: string; onCancel: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-accent/30 bg-accent/[0.07] px-4 py-2 text-sm font-medium text-accent">
      Pick a slot for the new {what}.
      <button
        type="button"
        onClick={onCancel}
        className="-my-1 ml-auto min-h-8 px-1 font-semibold underline underline-offset-2"
      >
        Cancel
      </button>
    </div>
  );
}
