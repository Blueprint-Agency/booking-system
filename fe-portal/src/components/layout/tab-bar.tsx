"use client";
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Link } from "@/components/ui/link";
import { cn } from "@/lib/utils";

/** The bar of pages along the bottom of both staff shells below `lg`, where the sidebar is not. */
export function TabBar({ children }: { children: ReactNode }) {
  return (
    <nav
      aria-label="Main"
      // What pins to the foot of the screen sits above this (`globals.css`).
      data-tab-bar
      className="sticky bottom-0 z-30 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] lg:hidden"
    >
      <ul className="mx-auto flex h-14 max-w-xl">{children}</ul>
    </nav>
  );
}

/** One tab: a page (`href`), or something the bar opens (`onOpen`). */
export function TabBarItem({
  label,
  icon: Icon,
  active,
  waiting,
  ...to
}: {
  label: string;
  icon: LucideIcon;
  active: boolean;
  /** What waits there; 0 shows no badge. */
  waiting: number;
} & ({ href: string } | { onOpen: () => void; expanded: boolean })) {
  const className = cn(
    "flex h-14 w-full flex-col items-center justify-center gap-1 px-0.5 text-[11px] -outline-offset-2",
    active ? "font-semibold text-accent" : "text-muted",
  );
  const body = (
    <>
      <span className="relative">
        <Icon aria-hidden className="h-5 w-5" />
        {waiting > 0 && (
          <span
            aria-label={`${waiting} pending`}
            className="absolute -top-1.5 left-4 min-w-[18px] rounded-full bg-warning px-1 text-center text-[11px] font-semibold leading-[18px] text-ink tabular-nums ring-2 ring-card"
          >
            {waiting}
          </span>
        )}
      </span>
      <span className="max-w-full truncate">{label}</span>
    </>
  );
  return (
    <li className="min-w-0 flex-1">
      {"href" in to ? (
        <Link href={to.href} onSight aria-current={active ? "page" : undefined} className={className}>
          {body}
        </Link>
      ) : (
        <button type="button" onClick={to.onOpen} aria-haspopup="dialog" aria-expanded={to.expanded} className={className}>
          {body}
        </button>
      )}
    </li>
  );
}
