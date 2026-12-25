import type { LucideIcon } from "lucide-react";
import {
  Banknote,
  Briefcase,
  CalendarDays,
  HandHeart,
  Mail,
  Package,
  QrCode,
  Settings,
  UserCog,
  Users,
} from "lucide-react";
import type { AttentionSummary } from "@/lib/attention";

export type NavScope = "global" | "workspace" | "both";

/** The groups that open and close, below the everyday pages. */
export type NavGroup = "Money" | "Packages" | "Team" | "Settings";

/**
 * Where an item sits. "Location" and "Studio" are the everyday pages, always in
 * view: the first under the location switcher that filters them, the second
 * below it, the same whichever location is picked. The rest fold away.
 */
export type NavPlace = "Location" | "Studio" | NavGroup;

export type NavCounts = AttentionSummary["by_group"];

export interface NavItem {
  label: string;
  href: string;
  /** Everyday pages have one; inside a group the group's own icon is enough. */
  icon?: LucideIcon;
  group: NavPlace;
  /** Role visibility (see `visibleToRole`): studio admins see every scope. NOT location filtering. */
  scope: NavScope;
  /**
   * True when the page's data changes with the location switcher. On a phone the
   * switcher is in the top bar on these pages only (`followsLocation`). Distinct
   * from `scope`, which is about role visibility.
   */
  workspaceScoped?: boolean;
  /** The attention count shown beside it. */
  badge?: keyof NavCounts;
}

export const NAV_ITEMS: NavItem[] = [
  // --- Every day, at the active location ---
  { group: "Location", label: "Schedule", href: "/admin/schedule", icon: CalendarDays, scope: "workspace", workspaceScoped: true },
  { group: "Location", label: "Check-in", href: "/admin/check-in", icon: QrCode, scope: "workspace", workspaceScoped: true, badge: "check_in" },
  // PT Requests IS location-scoped: pt_requests.location_id is set at request time
  // (the client picks a studio), so both this list and its count filter by the
  // active location. Contrast Corporate Requests, which has none until scheduled.
  { group: "Location", label: "PT Requests", href: "/admin/pt-requests", icon: HandHeart, scope: "workspace", workspaceScoped: true, badge: "pt_requests" },
  // ClassPass: its review queue and bookings are the active location's, and so is its
  // count. Its Setup tab is the studio's.
  { group: "Location", label: "ClassPass", href: "/admin/classpass", icon: Mail, scope: "global", workspaceScoped: true, badge: "classpass" },

  // --- Every day, the whole studio ---
  // The page is /admin/customers; the API behind it stays /portal/admin/clients.
  // /admin/clients redirects here (next.config.ts) for old bookmarks.
  { group: "Studio", label: "Customers", href: "/admin/customers", icon: Users, scope: "both" },
  { group: "Studio", label: "Corporate Requests", href: "/admin/corporate-requests", icon: Briefcase, scope: "both", badge: "corporate_requests" },

  // --- Money ---
  { group: "Money", label: "Finance", href: "/admin/finance", scope: "both" },
  // Payments members say they made to the studio's own PayNow QR, for an admin to
  // confirm. Its settings are a page of their own, under Settings.
  { group: "Money", label: "PayNow payments", href: "/admin/paynow", scope: "global", badge: "paynow" },
  // Unfinished purchases sit beside Finance rather than inside it: these
  // are not Money Events but money held against a sale that never happened, and
  // the page exists to be acted on.
  { group: "Money", label: "Partial payments", href: "/admin/purchases", scope: "both", badge: "part_payments" },
  // Every Receipt in the studio. The studio's money, so admins only:
  // the backend refuses an instructor every receipt route.
  { group: "Money", label: "Receipts", href: "/admin/receipts", scope: "global" },

  // --- Packages: what the studio sells, shared across locations ---
  { group: "Packages", label: "Class Packages", href: "/admin/classes", scope: "global" },
  { group: "Packages", label: "Private Sessions", href: "/admin/private-sessions", scope: "global" },
  { group: "Packages", label: "Corporate Packages", href: "/admin/packages/corporate", scope: "global" },
  // Merch is shop-floor stock with no location: one shelf, every location hands it over.
  { group: "Packages", label: "Merch", href: "/admin/merch", scope: "both" },
  // A Promo Code crosses products, so it gets a page of its own rather than a
  // tab inside one package's editor — unlike a Promotion, which belongs to
  // exactly one product and is edited there (spec-pre-launch-batch.md §11).
  { group: "Packages", label: "Promo Codes", href: "/admin/packages/promo-codes", scope: "global" },

  // --- Team ---
  // Instructors are managed under Staff → Instructors tab (merged), not a separate item.
  { group: "Team", label: "Staff", href: "/admin/staff", scope: "both" },
  // The queue holds every staff member's requests, admins' among them, and any
  // admin decides any of them (spec-instructor-leave.md § Access and visibility).
  // An admin's own leave is personal: it is in the account menu, not here.
  { group: "Team", label: "Leave", href: "/admin/leave", scope: "both", badge: "leave" },

  // --- Settings: set up once, changed now and then ---
  { group: "Settings", label: "Class Types", href: "/admin/class-types", scope: "global" },
  { group: "Settings", label: "Rooms", href: "/admin/rooms", scope: "both", workspaceScoped: true },
  // What the studio sells packages under (Yoga, Pilates).
  { group: "Settings", label: "Entities", href: "/admin/entities", scope: "global" },
  { group: "Settings", label: "Global Policy", href: "/admin/policy", scope: "global" },
  // What the studio's business documents say: its Business name,
  // the details its Receipts print and their number prefix.
  { group: "Settings", label: "Business details", href: "/admin/business-details", scope: "global" },
  // PayNow at checkout: on or off, the studio's QR, and its WhatsApp number and message.
  { group: "Settings", label: "PayNow settings", href: "/admin/paynow-settings", scope: "global" },
  // Which of the studio's emails go out: a switch each, locked ones shown.
  { group: "Settings", label: "Emails", href: "/admin/emails", scope: "global" },
  { group: "Settings", label: "Features", href: "/admin/feature-flags", scope: "global" },
];

export const NAV_GROUPS: { group: NavGroup; icon: LucideIcon }[] = [
  { group: "Money", icon: Banknote },
  { group: "Packages", icon: Package },
  { group: "Team", icon: UserCog },
  { group: "Settings", icon: Settings },
];

/** Whether `pathname` is the item's page or one beneath it. */
export function isCurrent(item: { href: string }, pathname: string): boolean {
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

/** The folding group `pathname` is in, or null on an everyday page or one the menu doesn't list. */
export function groupOf(pathname: string): NavGroup | null {
  const place = NAV_ITEMS.find((item) => isCurrent(item, pathname))?.group;
  return NAV_GROUPS.find((g) => g.group === place)?.group ?? null;
}

/** Whether the page at `pathname` shows only the location picked in the switcher. */
export function followsLocation(pathname: string): boolean {
  return NAV_ITEMS.some((item) => item.workspaceScoped && isCurrent(item, pathname));
}

/** Everything waiting on these items: what a closed group shows, so folding it hides no work. */
export function waitingIn(items: readonly NavItem[], counts: NavCounts): number {
  return items.reduce((sum, item) => sum + ((item.badge && counts[item.badge]) || 0), 0);
}
