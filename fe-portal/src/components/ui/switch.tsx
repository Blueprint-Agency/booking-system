"use client";
import type { ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

/**
 * On or off, taking effect as the page says it does: at once, or with its Save.
 * Name it: a `<label>` round it or for its `id`, or `aria-labelledby`.
 */
export function Switch({
  checked,
  onChange,
  className,
  ...rest
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "onClick" | "role" | "type" | "aria-checked">) {
  return (
    <button
      {...rest}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      // The before: box widens the hit area to thumb size without growing the switch.
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors before:absolute before:-inset-2 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:opacity-50",
        checked ? "bg-accent" : "bg-border",
        className,
      )}
    >
      <span
        className={cn(
          "inline-block h-5 w-5 rounded-full bg-white shadow transition-transform motion-reduce:transition-none",
          checked ? "translate-x-5" : "translate-x-0.5",
        )}
      />
    </button>
  );
}
