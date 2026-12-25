"use client";
import { usePathname } from "next/navigation";
import { StudioMark } from "@/components/brand/studio-mark";
import { useWorkspace } from "@/lib/workspace-context";
import { useAttention } from "@/components/attention/attention-provider";
import { MobileNavDrawer } from "./mobile-nav-drawer";
import { SidebarBrand, SidebarFrame, SidebarLink } from "./sidebar";
import { instructorNavItems, type InstructorNavItem } from "./instructor-nav-items";

interface BadgedNavItem extends InstructorNavItem {
  badge?: number;
}

function NavBrand() {
  return (
    <SidebarBrand href="/instructor/schedule">
      <StudioMark />
    </SidebarBrand>
  );
}

function NavLinkList({
  items,
  pathname,
  onNavigate,
}: {
  items: BadgedNavItem[];
  pathname: string;
  onNavigate?: () => void;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map((item) => {
        const isActive =
          pathname === item.href || pathname.startsWith(item.href + "/");
        return (
          <li key={item.href}>
            <SidebarLink
              href={item.href}
              label={item.label}
              icon={item.icon}
              active={isActive}
              badge={item.badge}
              onNavigate={onNavigate}
            />
          </li>
        );
      })}
    </ul>
  );
}

function useInstructorNavItems(): BadgedNavItem[] {
  const { may } = useWorkspace();
  // The attention provider's count for this instructor's own PT queue: the
  // backend already leaves it at 0 without Take PT bookings, so nothing is
  // asked for here (and no whole list is downloaded to count it).
  const { byGroup } = useAttention();
  const ptPending = may("take_pt_bookings") ? byGroup.pt_requests || undefined : undefined;

  // The instructor's own unfinished check-ins (their classes and private sessions).
  const unfinished = byGroup.check_in || undefined;

  return instructorNavItems(may).map((item) =>
    item.permission === "take_pt_bookings"
      ? { ...item, badge: ptPending }
      : item.href === "/instructor/check-in"
        ? { ...item, badge: unfinished }
        : item
  );
}

function NavContent({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname() ?? "";
  const items = useInstructorNavItems();
  return (
    <div className="px-2.5 pt-1 pb-6">
      <NavLinkList items={items} pathname={pathname} onNavigate={onNavigate} />
    </div>
  );
}

export function InstructorNav() {
  return (
    <SidebarFrame brand={<NavBrand />}>
      <NavContent />
    </SidebarFrame>
  );
}

export function InstructorMobileNavTrigger() {
  return (
    <MobileNavDrawer brand={<NavBrand />}>
      {(close) => <NavContent onNavigate={close} />}
    </MobileNavDrawer>
  );
}
