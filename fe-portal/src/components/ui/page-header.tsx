import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: string;
  actions?: ReactNode;
}

/** A page's name and what can be done on it. No description: the page has to say what it is by itself. */
export function PageHeader({ title, actions }: PageHeaderProps) {
  return (
    // Wraps: one action sits beside the title even on a phone, and more than fit drop under it.
    <header className="mb-5 flex min-h-14 flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b border-border pb-4 sm:mb-6">
      <h1 className="min-w-0 break-words text-xl font-semibold text-ink sm:text-2xl">{title}</h1>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
