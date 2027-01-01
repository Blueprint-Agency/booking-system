"use client";

import type { ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A plain table: headings, rows that line up under them, and a phone's shape
 * where a row is two columns, what it is and its amount. It is sized by its own
 * width, so the sidebar counts.
 *
 * Every row, the heading's among them, is a grid of the same `columns`: a class
 * list such as `"@[640px]:grid-cols-[6rem_minmax(0,1fr)_8rem]"`. Under 640px a
 * row is `1fr auto` whatever it says.
 */

/** A cell, or a part of one, only where there are columns. */
export const WIDE = "hidden @[640px]:block";
/** What stands in for the columns where there are none. */
export const NARROW = "@[640px]:hidden";

const ROW = "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-4 @[640px]:px-6";

/** The card a table stands on: edge to edge on a phone. */
export function TableCard({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "@container min-w-0 overflow-hidden border-y border-border bg-card max-md:-mx-4 md:rounded-xl md:border",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function DataTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="table" aria-label={label} className="text-sm text-ink">
      {children}
    </div>
  );
}

/** The headings. A phone's rows say their own, so it has none. */
export function TableHead({ columns, children }: { columns: string; children: ReactNode }) {
  return (
    <div role="rowgroup" className={WIDE}>
      <div role="row" className={cn(ROW, columns, "min-h-[42px] items-center text-xs text-muted")}>
        {children}
      </div>
    </div>
  );
}

export type Sorted = "ascending" | "descending" | "none";

/** One heading; with `onSort`, a button that puts the rows in its order. */
export function ColumnHead({
  children,
  sorted,
  onSort,
  end,
  className,
}: {
  children?: ReactNode;
  /** Whether the rows are in this column's order. */
  sorted?: Sorted;
  onSort?: () => void;
  /** Over figures, which stand at the right. */
  end?: boolean;
  className?: string;
}) {
  return (
    <span
      role="columnheader"
      aria-sort={sorted}
      className={cn("flex min-w-0 items-center whitespace-nowrap font-medium", end && "justify-end", className)}
    >
      {onSort ? (
        <button
          type="button"
          data-compact
          onClick={onSort}
          className={cn(
            "-mx-1 inline-flex min-h-[40px] items-center gap-1 rounded-sm px-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:min-h-tap",
            sorted && sorted !== "none" && "font-semibold text-ink",
          )}
        >
          {children}
          {sorted === "ascending" && <ArrowUp aria-hidden className="h-3.5 w-3.5" />}
          {sorted === "descending" && <ArrowDown aria-hidden className="h-3.5 w-3.5" />}
        </button>
      ) : (
        children
      )}
    </span>
  );
}

export function TableRow({
  columns,
  children,
  className,
  ...rest
}: { columns: string; children: ReactNode; className?: string } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div role="row" className={cn(ROW, columns, "border-t border-border/70 py-3", className)} {...rest}>
      {children}
    </div>
  );
}

export function Cell({ children, end, className }: { children?: ReactNode; end?: boolean; className?: string }) {
  return (
    <div role="cell" className={cn("min-w-0 break-words", end && "text-right tabular-nums", className)}>
      {children}
    </div>
  );
}

/** A few figures over a list, each under what it is. */
export function Figures({ items }: { items: { label: string; value: string }[] }) {
  return (
    <dl className="flex flex-wrap gap-x-10 gap-y-3">
      {items.map((i) => (
        <div key={i.label} className="min-w-0">
          <dt className="text-sm text-muted">{i.label}</dt>
          <dd className="break-words text-title font-semibold tabular-nums text-ink">{i.value}</dd>
        </div>
      ))}
    </dl>
  );
}
