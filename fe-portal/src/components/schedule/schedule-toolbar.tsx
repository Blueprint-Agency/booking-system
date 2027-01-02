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

export interface ShortHeading {
  /** In day view. The narrowest phones leave it out: the strip of days under it says it. */
  weekday?: string;
  date: string;
}

/**
 * The same in the words a phone has one line for: "Sat, 2 Jan", "4 – 10 Jan",
 * "Jan 2027". The year is left out of a day or week of this one. A day and its
 * month never part where a longer range has to take two lines.
 */
export function shortGridHeading(view: ScheduleView, cursor: string, first: string, last: string, today: string): ShortHeading {
  const day = (d: string, fmt = "d MMM") => formatPlainDay(d, fmt).replaceAll(" ", "\u00a0");
  const year = (d: string) => (d.slice(0, 4) === today.slice(0, 4) ? "" : ` ${d.slice(0, 4)}`);
  if (view === "day") return { weekday: formatPlainDay(cursor, "EEE"), date: day(cursor) + year(cursor) };
  if (view === "week") {
    const from = first.slice(0, 7) === last.slice(0, 7) ? day(first, "d") : day(first);
    return { date: `${from}\u00a0– ${day(last)}${year(last)}` };
  }
  return { date: formatPlainDay(cursor, "MMM yyyy") };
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

/** The arrows, with Today between them but on a phone, where it stands after the date. */
function PrevTodayNext({ onStep }: { onStep: (dir: -1 | 0 | 1) => void }) {
  return (
    // A thumb high on a phone, for the row that may wrap under it.
    <div className="flex items-center gap-1 max-sm:min-h-11 max-sm:gap-0">
      <Button variant="ghost" size="icon" aria-label="Previous" onClick={() => onStep(-1)}>
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <Button variant="secondary" size="sm" className="max-sm:hidden" onClick={() => onStep(0)}>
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
        "press-area inline-flex h-tool shrink-0 items-center justify-center gap-1.5 rounded-md border border-border px-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:hidden",
        active > 0 ? "border-accent/40 bg-accent/10 text-accent" : "bg-card text-ink",
      )}
      aria-expanded={open}
    >
      {/* Alone on a phone, where the row has no room for the word as well. */}
      <FilterIcon aria-hidden className="h-4 w-4" />
      <span className="max-sm:sr-only">Filters</span>
      {active > 0 && (
        <span className="rounded-full bg-accent px-1.5 text-label font-semibold text-white max-sm:absolute max-sm:-right-1.5 max-sm:-top-1.5">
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
 * views. On a phone it is one row, so that the days start high on the screen: the
 * views are a menu that says the one in use, and Filters is beside it. Where a
 * phone is too narrow for that, Today, the views and Filters take a second row.
 */
export function ScheduleToolbar({
  view,
  heading,
  shortHeading,
  onStep,
  onView,
  filters,
  active,
  onClear,
}: {
  view: ScheduleView;
  heading: string;
  /** What a phone says in its place (`shortGridHeading`). */
  shortHeading: ShortHeading;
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
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-border p-3 max-sm:gap-x-1 max-sm:gap-y-0 max-sm:px-2 max-sm:py-1 sm:flex-nowrap sm:p-4">
        <PrevTodayNext onStep={onStep} />

        <div className="flex-1 text-sm font-semibold text-ink max-sm:min-w-min sm:min-w-0 sm:truncate sm:text-base">
          <span className="sm:hidden">
            {shortHeading.weekday && <span className="max-[374px]:sr-only">{shortHeading.weekday}, </span>}
            {shortHeading.date}
          </span>
          <span className="max-sm:hidden">{heading}</span>
        </div>

        <div className="flex items-center gap-2 max-sm:ml-auto max-sm:min-h-11 max-sm:flex-wrap max-sm:justify-end max-sm:py-0.5">
          <Button variant="secondary" size="sm" className="max-sm:px-2 sm:hidden" onClick={() => onStep(0)}>
            Today
          </Button>
          <SelectMenu
            ariaLabel="View"
            size="sm"
            value={view}
            options={VIEWS}
            onChange={(v) => onView(v as ScheduleView)}
            typeToPick={false}
            className="w-auto shrink-0 sm:hidden"
            triggerClassName="gap-1 px-2 font-medium"
          />
          <div className="max-sm:hidden">
            <Segments value={view} options={VIEWS} onChange={onView} />
          </div>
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

/** The room at the grid's end for the notice that stands over it on a phone. */
export const PICKING = "max-md:pb-12";

/**
 * Says that the grid is waiting for a slot, until one is picked or Cancel. A
 * band under the toolbar; on a phone it stands over the grid's foot, just above
 * the tab bar, so that nothing moves as it comes and goes (`PICKING` lets the
 * last hours scroll clear of it). Mounted with nothing to say as well, so that a
 * screen reader hears it arrive.
 */
export function PickSlotBanner({ what, onCancel }: { what: string | undefined; onCancel: () => void }) {
  return (
    <div
      className={cn(
        what &&
          "flex items-center gap-x-2 gap-y-1 border-accent/30 text-sm font-medium text-accent max-md:fixed max-md:inset-x-0 max-md:bottom-[var(--tab-bar-height)] max-md:z-20 max-md:min-h-12 max-md:border-t max-md:bg-[color-mix(in_srgb,var(--color-accent)_7%,var(--color-card))] max-md:px-gutter md:flex-wrap md:border-b md:bg-accent/[0.07] md:px-4 md:py-2",
      )}
    >
      <span role="status" className="min-w-0">
        {what && `Pick a slot for the new ${what}.`}
      </span>
      {what && (
        <button
          type="button"
          onClick={onCancel}
          className="ml-auto min-h-11 shrink-0 px-1 font-semibold underline underline-offset-2 md:-my-1 md:min-h-8"
        >
          Cancel
        </button>
      )}
    </div>
  );
}
