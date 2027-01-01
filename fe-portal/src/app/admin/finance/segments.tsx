"use client";
import { cn } from "@/lib/utils";

/** One of a few views of the same list. None is pressed when `value` is in no option. */
export function Segments<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  /** What is being chosen, for a screen reader. */
  label: string;
  options: { value: T; label: string; disabled?: boolean }[];
  value: string;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="no-scrollbar inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-border bg-card p-1"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className={cn(
            "h-8 shrink-0 whitespace-nowrap rounded-sm px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent disabled:opacity-50",
            value === o.value ? "bg-accent text-white focus-visible:ring-white" : "text-muted hover:text-ink",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
