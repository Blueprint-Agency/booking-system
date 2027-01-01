"use client";
import { usePathname } from "next/navigation";
import { TopBar, TopBarStudio } from "./top-bar";
import { followsLocation } from "./nav-items";
import { WorkspaceSwitcher } from "./workspace-switcher";

export function AdminTopBar() {
  const pathname = usePathname() ?? "";
  return (
    <TopBar>
      {followsLocation(pathname) ? <WorkspaceSwitcher placement="topbar" /> : <TopBarStudio />}
    </TopBar>
  );
}
