import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { BackLink } from "./back-link";

/** A page's name: the one `h1`, at the one size a title has. */
export function PageTitle({ children, className }: { children: ReactNode; className?: string }) {
  return (
    // Not a stop for Tab: where focus goes when what had it has left the page (`keepFocus`).
    <h1 tabIndex={-1} className={cn("min-w-0 break-words text-title font-semibold text-ink outline-none", className)}>
      {children}
    </h1>
  );
}

export interface PageHeaderProps {
  title: string;
  /** On a page opened from another: that page's own name, and nothing before it. */
  back?: { href: string; label: string };
  /** A `Tag`, only for an exception: cancelled, archived, blocked. */
  tag?: ReactNode;
  /** On a page about one person: their `Avatar`, before their name. */
  picture?: ReactNode;
  /** One line under the name of the thing the page is about, commas between. */
  facts?: ReactNode;
  /** What can be done to the whole page, the main one last. */
  actions?: ReactNode;
  /** A tab bar follows, and stands close under it. */
  overTabs?: boolean;
}

/**
 * The top of every page: the way back, its name, and what can be done on it. No
 * line under it, and no description: the page has to say what it is by itself.
 */
export function PageHeader({ title, back, tag, picture, facts, actions, overTabs }: PageHeaderProps) {
  return (
    <>
      {back && <BackLink href={back.href}>{back.label}</BackLink>}
      {/* A long name takes more lines beside its button; when one word of it doesn't fit there, the button drops under it. */}
      <header className={cn("flex flex-wrap items-start justify-between gap-x-4 gap-y-2", back && "max-md:-mt-2", overTabs ? "md:mb-1" : "mb-2 md:mb-5")}>
        {picture && <div className="py-2 max-md:-mr-1 md:py-1">{picture}</div>}
        {/* As tall as a button, with or without one, so no page's name sits higher than another's. */}
        <div className="min-w-min max-w-full flex-1 basis-24 py-2 md:py-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <PageTitle>{title}</PageTitle>
            {tag}
          </div>
          {facts && <div className="[overflow-wrap:anywhere] text-sm text-muted md:mt-0.5">{facts}</div>}
        </div>
        {actions && <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-2 md:min-h-10">{actions}</div>}
      </header>
    </>
  );
}
