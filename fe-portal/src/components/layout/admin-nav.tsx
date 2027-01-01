"use client";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { Menu } from "lucide-react";
import { StudioMark } from "@/components/brand/studio-mark";
import { useAttention } from "@/components/attention/attention-provider";
import { runsStudio, visibleToRole } from "@/lib/staff-role";
import { useStoredSetting } from "@/lib/use-stored-setting";
import { useWorkspace } from "@/lib/workspace-context";
import { MobileNavDrawer } from "./mobile-nav-drawer";
import {
  groupOf,
  isCurrent,
  NAV_GROUPS,
  NAV_ITEMS,
  waitingIn,
  type NavCounts,
  type NavItem,
  type NavPlace,
} from "./nav-items";
import { SidebarBrand, SidebarFrame, SidebarGroup, SidebarLink } from "./sidebar";
import { TabBar, TabBarItem } from "./tab-bar";
import { WorkspaceSwitcher } from "./workspace-switcher";

function NavBrand() {
  return (
    <SidebarBrand href="/admin/schedule">
      <StudioMark />
    </SidebarBrand>
  );
}

function NavLinkList({
  items,
  pathname,
  counts,
  onNavigate,
}: {
  items: NavItem[];
  pathname: string;
  counts: NavCounts;
  onNavigate?: () => void;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map((item) => (
        <li key={item.href}>
          <SidebarLink
            href={item.href}
            label={item.label}
            icon={item.icon}
            active={isCurrent(item, pathname)}
            badge={waitingIn([item], counts)}
            onNavigate={onNavigate}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * Which folding group is open: one at a time, so the menu stays short, and kept
 * for the tab. Arriving on a page inside a group opens it, from a link in the
 * page or the bell as from the menu.
 */
function useOpenGroup(pathname: string) {
  const here = groupOf(pathname);
  const [stored, store] = useStoredSetting("portal.nav.open", "session");
  // On every page, not only on a change of group: another group may be open by now.
  useEffect(() => {
    if (here) store(here);
  }, [here, pathname, store]);
  const open = stored ?? here;
  return { open, toggle: (group: string) => store(open === group ? "" : group) };
}

function NavContent({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  const { role } = useWorkspace();
  const { byGroup } = useAttention();
  const { open, toggle } = useOpenGroup(pathname);

  // The nav draws before the staff member is known (and, for an instructor,
  // while the shell bounces them out), so the admin-only counts wait for the role.
  const counts: NavCounts = runsStudio(role) ? byGroup : {};
  const itemsIn = (place: NavPlace) =>
    NAV_ITEMS.filter((item) => item.group === place && visibleToRole(item, role));
  const list = (place: NavPlace) => (
    <NavLinkList items={itemsIn(place)} pathname={pathname} counts={counts} onNavigate={onNavigate} />
  );

  return (
    <div className="px-2.5 pt-1 pb-4">
      {list("Location")}
      <div className="mx-3 my-2.5 border-t border-border" />
      {list("Studio")}
      <div className="mt-0.5 space-y-0.5">
        {NAV_GROUPS.map(({ group, icon }) => {
          const items = itemsIn(group);
          if (items.length === 0) return null;
          return (
            <SidebarGroup
              key={group}
              label={group}
              icon={icon}
              active={items.some((item) => isCurrent(item, pathname))}
              waiting={waitingIn(items, counts)}
              open={open === group}
              onToggle={() => toggle(group)}
            >
              {list(group)}
            </SidebarGroup>
          );
        })}
      </div>
    </div>
  );
}

export function AdminNav() {
  const pathname = usePathname() ?? "";
  return (
    <SidebarFrame brand={<NavBrand />} top={<WorkspaceSwitcher placement="sidebar" />}>
      <NavContent pathname={pathname} />
    </SidebarFrame>
  );
}

/** The pages with a tab of their own on a phone: the two an admin is in and out of all day. */
const TABS = NAV_ITEMS.filter((item) => item.href === "/admin/schedule" || item.href === "/admin/check-in");

/**
 * Below `lg`, where there is no sidebar: Schedule and Attendance along the
 * bottom, and More, which opens the whole menu. What waits on the pages in it
 * is counted on More, so a closed menu hides no work.
 */
export function AdminTabBar() {
  const pathname = usePathname() ?? "";
  const { role } = useWorkspace();
  const { byGroup } = useAttention();
  const counts: NavCounts = runsStudio(role) ? byGroup : {};
  const rest = NAV_ITEMS.filter((item) => !TABS.includes(item) && visibleToRole(item, role));
  const onATab = TABS.some((item) => isCurrent(item, pathname));
  return (
    <TabBar>
      {TABS.map((item) => (
        <TabBarItem
          key={item.href}
          href={item.href}
          label={item.label}
          icon={item.icon!}
          active={isCurrent(item, pathname)}
          waiting={waitingIn([item], counts)}
        />
      ))}
      <MobileNavDrawer
        brand={<NavBrand />}
        top={<WorkspaceSwitcher placement="sidebar" />}
        trigger={(open, expanded) => (
          <TabBarItem label="More" icon={Menu} active={!onATab} waiting={waitingIn(rest, counts)} onOpen={open} expanded={expanded} />
        )}
      >
        {(close) => <NavContent pathname={pathname} onNavigate={close} />}
      </MobileNavDrawer>
    </TabBar>
  );
}
