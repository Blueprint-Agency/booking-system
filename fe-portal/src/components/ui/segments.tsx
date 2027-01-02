"use client";
import { cn } from "@/lib/utils";

/**
 * The same data drawn another way: Day, Week, Month, List. Other rows, or another
 * part of a page, are tabs; inside a tab, a list in two or three parts is this,
 * each with how many it holds.
 */
export function Segments<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  /** What is being chosen, for a screen reader. */
  label?: string;
  options: readonly { value: T; label: string; count?: number }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      // On a phone as tall as the small buttons beside it, its line drawn inside that height.
      className="inline-flex items-center rounded-md border border-border bg-paper max-md:border-0 max-md:ring-1 max-md:ring-inset max-md:ring-border max-[259px]:flex-wrap md:p-0.5"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "press-area h-tool rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-7 md:rounded-sm md:px-3",
            value === o.value ? "bg-card text-ink max-md:border max-md:border-border md:shadow-soft" : "text-muted hover:text-ink",
          )}
        >
          {o.label}
          {o.count !== undefined && <span className="ml-1.5 font-normal tabular-nums">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}
