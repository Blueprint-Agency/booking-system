import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A page's name: the one `h1`, at the one size a title has. */
export function PageTitle({ children, className }: { children: ReactNode; className?: string }) {
  return <h1 className={cn("min-w-0 break-words text-title font-semibold text-ink", className)}>{children}</h1>;
}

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
        "flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-3 md:min-h-14",
        overTabs ? "mb-1" : "mb-4 border-b border-border pb-3 md:mb-6 md:pb-4",
      )}
    >
      <PageTitle>{title}</PageTitle>
      {actions && <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
