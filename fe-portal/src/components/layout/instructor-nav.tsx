"use client";
import { Link } from "@/components/ui/link";
import { usePathname } from "next/navigation";
import { StudioMark } from "@/components/brand/studio-mark";
import { useWorkspace } from "@/lib/workspace-context";
import { useAttention } from "@/components/attention/attention-provider";
import { cn } from "@/lib/utils";
import { isCurrent } from "./nav-items";
import { SidebarBrand, SidebarFrame, SidebarLink } from "./sidebar";
import { instructorNavItems } from "./instructor-nav-items";

/** The pages this instructor may open, each with whether it is in front and what waits on it. */
function useInstructorNav() {
  const pathname = usePathname() ?? "";
  const { may } = useWorkspace();
  // The attention provider's counts are this instructor's own, at every location:
  // the backend leaves PT at 0 without Take PT bookings, so nothing is asked for here.
  const { byGroup } = useAttention();
  return instructorNavItems(may).map((item) => ({
    ...item,
    active: isCurrent(item, pathname),
    waiting: (item.badge && byGroup[item.badge]) || 0,
  }));
}

export function InstructorNav() {
  const items = useInstructorNav();
  return (
    <SidebarFrame
      brand={
        <SidebarBrand href="/instructor/schedule">
          <StudioMark />
        </SidebarBrand>
      }
    >
      <ul className="space-y-0.5 px-2.5 pb-6 pt-1">
        {items.map((item) => (
          <li key={item.href}>
            <SidebarLink
              href={item.href}
              label={item.label}
              icon={item.icon}
              active={item.active}
              badge={item.waiting}
            />
          </li>
        ))}
      </ul>
    </SidebarFrame>
  );
}

/**
 * The same pages below `lg`, as tabs along the bottom: an instructor is on a
 * phone between classes, so every page is one tap from any other, with no menu
 * to open first.
 */
export function InstructorTabBar() {
  const { currentStaff } = useWorkspace();
  const all = useInstructorNav();
  // Whether PT Requests is one of them is only known with the staff member. The
  // bar waits for that, empty, so no tab moves from under a thumb.
  const items = currentStaff ? all : [];
  return (
    <nav
      aria-label="Main"
      // What pins to the foot of the screen sits above this (`globals.css`).
      data-tab-bar
      className="sticky bottom-0 z-30 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] lg:hidden"
    >
      <ul className="mx-auto flex h-14 max-w-xl">
        {items.map(({ href, label, icon: Icon, active, waiting }) => (
          <li key={href} className="min-w-0 flex-1">
            <Link
              href={href}
              onSight
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex h-14 flex-col items-center justify-center gap-1 px-0.5 text-[11px] -outline-offset-2",
                active ? "font-semibold text-accent" : "text-muted"
              )}
            >
              <span className="relative">
                <Icon className="h-5 w-5" />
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
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
