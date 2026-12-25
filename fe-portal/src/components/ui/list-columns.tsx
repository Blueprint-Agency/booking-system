import { cn } from "@/lib/utils";

/**
 * A list row that lines up in columns from `lg` and stacks below it. Give the
 * row and its `ListHeader` the same `lg:grid-cols-[…]`; a wrapper that groups
 * cells for the stacked shape steps aside with `lg:contents`.
 */
export const LIST_ROW = "lg:grid lg:items-center lg:gap-x-6";

/** The column names, over the rows. The rows read on their own, so a screen reader skips these. */
export function ListHeader({ columns, labels }: { columns: string; labels: string[] }) {
  return (
    <div
      aria-hidden
      className={cn("hidden border-b border-border px-4 py-2.5 text-xs font-medium text-muted", LIST_ROW, columns)}
    >
      {labels.map((l) => (
        <span key={l}>{l}</span>
      ))}
    </div>
  );
}
