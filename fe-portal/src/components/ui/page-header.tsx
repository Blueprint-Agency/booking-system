import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface PageHeaderProps {
  title: string;
  actions?: ReactNode;
  /** A tab bar follows and draws the line under the header itself: one line, not two. */
  overTabs?: boolean;
}

/** A page's name and what can be done on it. No description: the page has to say what it is by itself. */
export function PageHeader({ title, actions, overTabs }: PageHeaderProps) {
  return (
    // Wraps: one action sits beside the title even on a phone, and more than fit drop under it.
    <header
      className={cn(
        "flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-3",
        overTabs ? "mb-1" : "mb-5 border-b border-border pb-4 sm:mb-6",
      )}
    >
      <h1 className="min-w-0 break-words text-xl font-semibold text-ink sm:text-2xl">{title}</h1>
      {actions && <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
