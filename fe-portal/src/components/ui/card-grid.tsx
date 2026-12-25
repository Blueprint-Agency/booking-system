import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Cards side by side, as many to a row as fit: one on a phone, more as the page
 * widens. No breakpoint has to know whether the sidebar is open.
 */
export function CardGrid({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-4", className)}>
      {children}
    </div>
  );
}
