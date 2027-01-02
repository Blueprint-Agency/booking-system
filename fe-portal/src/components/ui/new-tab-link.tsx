import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A name in a list, as the way to its page in a new tab, so the list stays as
 * it was left: its place, its filters and what is typed in it. It stands over a
 * row that is itself pressed (`PRESSED`).
 */
export const NewTabLink = ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    className={cn(
      // In the line, so that what follows a name of two lines stays beside its end. The
      // padding makes the press a little taller than the words and moves nothing.
      "relative z-10 break-words rounded-sm py-1 underline decoration-muted/50 underline-offset-[3px] hover:text-accent hover:decoration-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
      className,
    )}
  >
    {children}
    <span className="sr-only"> (opens in a new tab)</span>
  </a>
);
