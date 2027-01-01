"use client";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Brings a pill picked off the edge of a phone back into view. Only its own row
 * scrolls: `scrollIntoView` would drag the page down to pills below the fold as
 * they mount.
 */
function showPill(el: HTMLButtonElement | null) {
  const row = el?.parentElement;
  if (!el || !row) return;
  const pill = el.getBoundingClientRect();
  const view = row.getBoundingClientRect();
  if (pill.left < view.left) row.scrollLeft += pill.left - view.left;
  else if (pill.right > view.right) row.scrollLeft += pill.right - view.right;
}

/**
 * One of the attendance list's filters, with how many it holds. They are the
 * only pills that filter: every other list has tabs and a `FilterBar`.
 *
 * Drawn 36px on a phone and pressed at 44 (`press-area`); `data-compact` keeps
 * the touch floor in `globals.css` from drawing it taller.
 */
export function FilterPill({
  pressed,
  onClick,
  count,
  children,
  ...rest
}: {
  pressed: boolean;
  onClick: () => void;
  count: number;
  children: ReactNode;
} & { "data-filter": string }) {
  return (
    <button
      ref={pressed ? showPill : undefined}
      type="button"
      data-compact
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "press-area inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border pl-3 pr-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 md:h-8 md:pointer-coarse:h-9",
        pressed ? "border-accent bg-accent text-white" : "border-border bg-card text-ink hover:border-accent/40",
      )}
      {...rest}
    >
      {children}
      <span
        className={cn(
          "min-w-5 rounded-full px-1.5 py-0.5 text-center text-label font-semibold tabular-nums",
          pressed ? "bg-white/20 text-white" : "bg-paper text-muted",
        )}
      >
        {count}
      </span>
    </button>
  );
}
