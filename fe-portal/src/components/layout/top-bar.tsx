"use client";
import type { ReactNode } from "react";
import { AttentionBell } from "@/components/attention/attention-bell";
import { StudioMark } from "@/components/brand/studio-mark";
import { DevRoleSwitcher } from "./dev-role-switcher";

/** Both staff shells' top bar: the bell and the account menu, and below `lg` what the sidebar would say. */
export function TopBar({ children }: { children: ReactNode }) {
  return (
    <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-2 border-b border-border bg-card/95 px-gutter backdrop-blur md:px-6 lg:justify-end">
      <div className="flex min-w-0 items-center gap-2 lg:hidden">{children}</div>
      {/* On a phone the picture stands at the page's edge, and its press reaches past it. */}
      <div className="flex shrink-0 items-center max-md:-mr-1.5 md:gap-3">
        <AttentionBell />
        <DevRoleSwitcher />
      </div>
    </header>
  );
}

/**
 * Whose portal this is, where no sidebar says it. On a phone a logo is capped,
 * so a wide one leaves room for the menu button, the bell and the account menu.
 */
export function TopBarStudio() {
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-ink [&>span+span]:truncate [&>span:first-child]:shrink-0 max-md:[&_img]:max-w-[40vw]">
      <StudioMark />
    </div>
  );
}
