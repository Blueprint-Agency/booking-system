"use client";
import { cn } from "@/lib/utils";

export interface FilterChipsProps<T extends string> {
  /** What is being filtered, for a screen reader: "Filter requests". */
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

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
 * A list's one-at-a-time filter. Thumb-sized on a phone, where the row scrolls
 * sideways rather than wrapping one chip onto a line of its own.
 */
export function FilterChips<T extends string>({ label, options, value, onChange, className }: FilterChipsProps<T>) {
  return (
    <div
      role="group"
      aria-label={label}
      // The margin and padding give the focus ring room inside the scroll area.
      className={cn("no-scrollbar -mx-1 flex max-w-full gap-1.5 overflow-x-auto px-1 py-0.5 text-xs", className)}
    >
      {options.map((o) => (
        <button
          key={o.value}
          ref={value === o.value ? showChip : undefined}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "h-9 shrink-0 whitespace-nowrap rounded-full border px-3.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:h-8",
            value === o.value
              ? "border-accent bg-accent text-white"
              : "border-border bg-card text-muted hover:bg-paper hover:text-ink",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
