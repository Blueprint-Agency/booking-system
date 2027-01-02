"use client";
import { usePathname } from "next/navigation";
import { StudioMark } from "@/components/brand/studio-mark";
import { useWorkspace } from "@/lib/workspace-context";
import { useAttention } from "@/components/attention/attention-provider";
import { isCurrent } from "./nav-items";
import { SidebarBrand, SidebarFrame, SidebarLink } from "./sidebar";
import { instructorNavItems } from "./instructor-nav-items";
import { TabBar, TabBarItem } from "./tab-bar";

/** The pages this instructor may open, each with whether it is in front and what waits on it. */
function useInstructorNav() {
  const pathname = usePathname() ?? "";
  const { may } = useWorkspace();
  // The attention provider's counts are this instructor's own, at every location:
  // the backend leaves PT at 0 without Manage PT sessions, so nothing is asked for here.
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
    <TabBar>
      {items.map(({ href, label, icon, active, waiting }) => (
        <TabBarItem key={href} href={href} label={label} icon={icon} active={active} waiting={waiting} />
      ))}
    </TabBar>
  );
}
