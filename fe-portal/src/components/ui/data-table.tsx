"use client";

import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button, type ButtonProps } from "./button";
import { Link } from "./link";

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

const ROW = "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-gutter @[640px]:px-6";

/** The card a table stands on: edge to edge on a phone. */
export function TableCard({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "@container min-w-0 overflow-hidden border-y border-border bg-card max-md:-mx-gutter md:rounded-xl md:border",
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

/** The heading over a column of `RowActions`. */
export function ActionsHead() {
  return (
    <ColumnHead>
      <span className="sr-only">Actions</span>
    </ColumnHead>
  );
}

/**
 * The name of a row that has a page of its own, as the link to it. A press
 * anywhere on the row follows it: give the row `className={PRESSED}`, and
 * anything else on it that acts stands over the press (`RowActions` does).
 */
export function RowLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <Link
      href={href}
      className={cn(
        "font-semibold text-ink after:absolute after:inset-0 hover:text-accent focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent",
        className,
      )}
    >
      {children}
    </Link>
  );
}

/** A row that is pressed anywhere on it: `RowLink`, `RowToggle`. */
export const PRESSED = "relative hover:bg-paper";

/** The name of a row whose details are in a dialog: a press anywhere on the row opens it. The row is `PRESSED`, and ends in a `RowChevron`. */
export function RowButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      data-compact
      aria-haspopup="dialog"
      onClick={onClick}
      className="max-w-full break-words text-left font-semibold text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent"
    >
      {children}
    </button>
  );
}

/** At a pressed row's end: there is more behind it. In the heading, `hidden` keeps its column. */
export function RowChevron({ hidden }: { hidden?: boolean }) {
  return (
    <span aria-hidden className="flex items-center self-center">
      {!hidden && <ChevronRight className="h-4 w-4 text-muted" />}
    </span>
  );
}

/** The name of a row with no page of its own: pressed, its details open under it (`RowDetails`). The row is `PRESSED`. */
export function RowToggle({
  open,
  onToggle,
  controls,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  /** The `id` of its `RowDetails`. */
  controls: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-compact
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
      // Focus is the app's own outline (`globals.css`), round the name and not the row: a
      // browser draws it on any key after a press, and it would cut the row off from its details.
      className="flex max-w-full items-start gap-1.5 text-left font-semibold text-ink after:absolute after:inset-0"
    >
      <ChevronRight
        aria-hidden
        className={cn("mt-0.5 h-4 w-4 shrink-0 text-muted transition-transform motion-reduce:transition-none", open && "rotate-90")}
      />
      <span className="min-w-0 break-words">{children}</span>
    </button>
  );
}

/** What an opened row holds: `Facts`, then what can be done. In line with the name over it. */
export function RowDetails({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
  return (
    <div role="row" id={id}>
      <div
        role="cell"
        // At the left, the row's own padding, its arrow and the gap after it.
        className={cn(
          "space-y-4 bg-paper px-gutter pb-4 pl-9.5 pt-1 @[640px]:px-6 @[640px]:pb-5 @[640px]:pl-11.5",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** Labels with their values, side by side as they fit. One with nothing to say is left out. */
export function Facts({
  items,
  lines,
}: {
  items: readonly (readonly [label: string, value: ReactNode])[];
  /** A line to each, for values too long to share one: an email, an ID. */
  lines?: boolean;
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-1 gap-x-6 text-sm",
        lines ? "gap-y-2" : "gap-y-3 min-[340px]:grid-cols-2 @[900px]:grid-cols-4",
      )}
    >
      {items.map(
        ([label, value]) =>
          value !== null &&
          value !== undefined &&
          value !== false &&
          value !== "" && (
            <div
              key={label}
              className={cn("min-w-0", lines && "@[640px]:grid @[640px]:grid-cols-[9rem_minmax(0,1fr)] @[640px]:items-baseline")}
            >
              <dt className="text-xs text-muted">{label}</dt>
              <dd className="whitespace-pre-line break-words font-medium text-ink">{value}</dd>
            </div>
          ),
      )}
    </dl>
  );
}

/**
 * What can be done to a row, in words, always in view: three at most. The row's
 * last cell. On a phone it is a line of its own under the rest.
 */
export function RowActions({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Cell
      className={cn(
        "relative z-10 col-span-full -mb-2 -ml-3 w-fit @[640px]:col-span-1 @[640px]:-my-1.5 @[640px]:-mr-3 @[640px]:ml-0 @[640px]:w-auto pointer-coarse:@[640px]:-my-3",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-y-1 @[640px]:justify-end @[640px]:gap-y-0">{children}</div>
    </Cell>
  );
}

export function RowAction({
  danger,
  className,
  ...props
}: Omit<ButtonProps, "variant" | "size"> & {
  /** It deletes, cancels or refunds. */
  danger?: boolean;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={cn(danger ? "text-error hover:bg-error/10 hover:text-error" : "text-accent", className)}
      {...props}
    />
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
