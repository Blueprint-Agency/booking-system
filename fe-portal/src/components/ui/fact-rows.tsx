import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface FactRow {
  label: string;
  value: ReactNode;
  /** A quieter line under the value. */
  note?: ReactNode;
  /** What changes it: a `FactAction`, at the row's end. */
  action?: ReactNode;
}

/** One thing in full: a line to each fact, and beside it what changes that fact. */
export function FactRows({ rows, className }: { rows: readonly (FactRow | false | null | undefined | "")[]; className?: string }) {
  return (
    <dl className={cn("divide-y divide-border/70 text-sm", className)}>
      {rows.map(
        (row) =>
          row && (
            <div
              key={row.label}
              className="grid grid-cols-[6rem_minmax(0,1fr)_auto] items-baseline gap-x-3 py-2.5 md:grid-cols-[8.5rem_minmax(0,1fr)_auto] md:gap-x-4 pointer-coarse:py-3"
            >
              <dt className="text-muted">{row.label}</dt>
              <dd className={cn("min-w-0 break-words text-ink", !row.action && "col-span-2")}>
                {row.value}
                {row.note && <span className="mt-0.5 block text-xs text-muted">{row.note}</span>}
              </dd>
              {row.action && <dd>{row.action}</dd>}
            </div>
          ),
      )}
    </dl>
  );
}

/** What changes one fact, in a word or two. Its `aria-label` names the fact too: a page has several. */
export function FactAction({ danger, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { danger?: boolean }) {
  return (
    <button
      type="button"
      data-compact
      className={cn(
        "tap-area whitespace-nowrap rounded font-semibold underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50",
        danger ? "text-error" : "text-accent",
        className,
      )}
      {...props}
    />
  );
}
