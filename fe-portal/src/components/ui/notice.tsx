import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Something the page has to say before it can be used well: amber where it needs
 * attention, red where something did not work. One sentence, and at most one
 * thing to do about it.
 *
 * Red is an `alert`, read out as it appears. Amber says nothing by itself: give
 * it `role="status"` where it comes up in answer to something.
 */
export function Notice({
  tone,
  action,
  children,
  className,
  ...rest
}: {
  tone: "amber" | "red";
  /** A button or a link, at its end. */
  action?: ReactNode;
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      role={tone === "red" ? "alert" : undefined}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg px-4 py-3 text-sm max-md:px-3 max-md:py-2",
        tone === "red" ? "bg-error/10 text-error" : "bg-warning/15 text-warning-ink",
        className,
      )}
      {...rest}
    >
      <div className="min-w-0 flex-1 basis-48 break-words">{children}</div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
