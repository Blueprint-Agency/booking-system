"use client";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Brings a chip picked off the edge of a phone back into view. Only its own row
 * scrolls: `scrollIntoView` would drag the page down to chips below the fold as
 * they mount.
 */
export function showChip(el: HTMLButtonElement | null) {
  const row = el?.parentElement;
  if (!el || !row) return;
  const chip = el.getBoundingClientRect();
  const view = row.getBoundingClientRect();
  if (chip.left < view.left) row.scrollLeft += chip.left - view.left;
  else if (chip.right > view.right) row.scrollLeft += chip.right - view.right;
}

/**
 * A row of chips: on a phone it scrolls sideways, out to the edges of the screen,
 * rather than wrapping one onto a line of its own. Its own padding holds the focus
 * ring and the part of a chip's press that is not drawn.
 */
export const CHIP_ROW =
  "no-scrollbar flex min-w-0 max-w-full gap-2 overflow-x-auto py-1 max-md:-mx-4 max-md:max-w-none max-md:px-4 md:-mx-1 md:px-1";

/**
 * A pill, drawn 36px on a phone and pressed at 44: with `data-compact`, which
 * keeps the touch floor in `globals.css` from drawing it taller, the rest of the
 * press is its `::after`.
 */
export const chipStyles = (pressed = false) =>
  cn(
    "relative inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-8",
    pressed ? "border-accent bg-accent text-white" : "border-border bg-card text-ink hover:border-accent/40",
  );

/** One of a row of pills, pressed or not. */
export function FilterChip({
  pressed,
  onClick,
  count,
  children,
  ...rest
}: {
  pressed: boolean;
  onClick: () => void;
  /** How many it holds, at its end. */
  count?: number;
  children: ReactNode;
} & { "aria-expanded"?: boolean; "data-filter"?: string }) {
  return (
    <button
      ref={pressed ? showChip : undefined}
      type="button"
      data-compact
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(chipStyles(pressed), count !== undefined && "pr-2")}
      {...rest}
    >
      {children}
      {count !== undefined && (
        <span
          className={cn(
            "min-w-5 rounded-full px-1.5 py-0.5 text-center text-label font-semibold tabular-nums",
            pressed ? "bg-white/20 text-white" : "bg-paper text-muted",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}

export interface FilterChipsProps<T extends string> {
  /** What is being filtered, for a screen reader: "Filter requests". */
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

/** A list's one-at-a-time filter. */
export function FilterChips<T extends string>({ label, options, value, onChange, className }: FilterChipsProps<T>) {
  return (
    <div role="group" aria-label={label} className={cn(CHIP_ROW, className)}>
      {options.map((o) => (
        <FilterChip key={o.value} pressed={value === o.value} onClick={() => onChange(o.value)}>
          {o.label}
        </FilterChip>
      ))}
    </div>
  );
}
