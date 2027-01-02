import {
  CalendarDays,
  CalendarOff,
  HandHeart,
  QrCode,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import type { AttentionSummary } from "@/lib/attention";
import type { InstructorPermission } from "@/lib/instructor-permissions";

export interface InstructorNavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  /** The Instructor Permission the page needs; absent means every instructor has it. */
  permission?: InstructorPermission;
  /** The attention count shown beside it. */
  badge?: keyof AttentionSummary["by_group"];
}

// In the order a teaching day uses them, and never more than five: below `lg`
// they are the tab bar, all on one row. Their profile is in the account menu.
//
// What an instructor needs to teach is never behind a switch; only PT Requests
// is, since the queue it shows is Manage PT sessions' (be/docs/adr/0012).
export const INSTRUCTOR_NAV_ITEMS: InstructorNavItem[] = [
  { label: "Schedule", href: "/instructor/schedule", icon: CalendarDays },
  { label: "Attendance", href: "/instructor/check-in", icon: QrCode, badge: "check_in" },
  { label: "PT requests", href: "/instructor/pt-requests", icon: HandHeart, permission: "take_pt_bookings", badge: "pt_requests" },
  { label: "Teaching log", href: "/instructor/payroll", icon: Wallet },
  { label: "My leave", href: "/instructor/leave", icon: CalendarOff },
];

/** The nav items this staff member may open, `may` being the workspace's `mayDo`. */
export function instructorNavItems(may: (key: InstructorPermission) => boolean): InstructorNavItem[] {
  return INSTRUCTOR_NAV_ITEMS.filter((item) => !item.permission || may(item.permission));
}
