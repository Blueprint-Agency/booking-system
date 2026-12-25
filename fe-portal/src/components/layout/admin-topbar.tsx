"use client";
import { usePathname } from "next/navigation";
import { TopBar, TopBarStudio } from "./top-bar";
import { AdminMobileNavTrigger } from "./admin-nav";
import { followsLocation } from "./nav-items";
import { WorkspaceSwitcher } from "./workspace-switcher";

export function AdminTopBar() {
  const pathname = usePathname() ?? "";
  return (
    <TopBar>
      <AdminMobileNavTrigger />
      {followsLocation(pathname) ? <WorkspaceSwitcher placement="topbar" /> : <TopBarStudio />}
    </TopBar>
  );
}
