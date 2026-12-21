import type { LucideIcon } from "lucide-react";
import {
  BadgeCheck,
  Tag,
  Ticket,
  DoorOpen,
  Shield,
  Layers,
  UserRound,
  Briefcase,
  CalendarDays,
  CalendarOff,
  CalendarMinus,
  QrCode,
  HandHeart,
  Users,
  ToggleRight,
  UserCog,
  Wallet,
  HandCoins,
  ShoppingBag,
  ReceiptText,
  Mail,
  Send,
  Shapes,
} from "lucide-react";

export type NavScope = "global" | "workspace" | "both";

export interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  group: NavGroup;
  /** Role visibility (see `visibleToRole`): studio admins see every scope. NOT location filtering. */
  scope: NavScope;
  /**
   * True when the surface's data changes with the topbar workspace switcher
   * (filtered by the active location). These render in the "workspace zone" at the
   * top of the sidebar, under a header named after the active location. Distinct
   * from `scope`, which is about role visibility.
   */
  workspaceScoped?: boolean;
  badgeKey?: "ptRequestsPending" | "corporateRequestsPending" | "checkInUnfinished" | "leavePending" | "classpassPending" | "paynowPending";
}

export type NavGroup = "Finance" | "Config" | "Packages" | "People" | "Settings";

export const NAV_ITEMS: NavItem[] = [
  // --- Workspace zone (switcher-controlled; rendered at top under the location name) ---
  // group is ignored for workspaceScoped items (they render in the workspace zone),
  // but must still be a valid NavGroup for the type.
  { group: "Settings", label: "Schedule", href: "/admin/schedule", icon: CalendarDays, scope: "workspace", workspaceScoped: true },
  { group: "Settings", label: "Check-in", href: "/admin/check-in", icon: QrCode, scope: "workspace", workspaceScoped: true, badgeKey: "checkInUnfinished" },
  // PT Requests IS location-scoped: pt_requests.location_id is set at request time
  // (the client picks a studio), so both this list and the pending badge filter by the
  // active workspace. Contrast Corporate below, which has no location until scheduled.
  { group: "Settings", label: "PT Requests", href: "/admin/pt-requests", icon: HandHeart, scope: "workspace", workspaceScoped: true, badgeKey: "ptRequestsPending" },
  // ClassPass: its review queue and bookings are the active location's, and so is its
  // badge. Its Setup tab is the studio's.
  { group: "Settings", label: "ClassPass", href: "/admin/classpass", icon: Mail, scope: "global", workspaceScoped: true, badgeKey: "classpassPending" },
  { group: "Settings", label: "Rooms", href: "/admin/rooms", icon: DoorOpen, scope: "both", workspaceScoped: true },

  // --- Finance (operations surface; both roles view records + edit pay) ---
  { group: "Finance", label: "Finance", href: "/admin/finance", icon: Wallet, scope: "both" },
  // Unfinished purchases sit beside Finance rather than inside it: these
  // are not Money Events but money held against a sale that never happened, and
  // the page exists to be acted on. Both roles see the list; only a superadmin
  // refunds, gated at the backend the same way every other Refund is.
  { group: "Finance", label: "Partial payments", href: "/admin/purchases", icon: HandCoins, scope: "both" },
  // Payments members say they made to the studio's own PayNow QR, for an admin to
  // confirm. Its settings are a page of their own, under Settings.
  { group: "Finance", label: "PayNow payments", href: "/admin/paynow", icon: BadgeCheck, scope: "global", badgeKey: "paynowPending" },
  // Every Receipt in the studio. The studio's money, so admins only:
  // the backend refuses an instructor every receipt route.
  { group: "Finance", label: "Receipts", href: "/admin/receipts", icon: ReceiptText, scope: "global" },

  // --- Config (global building blocks, shared across locations) ---
  { group: "Config", label: "Class Types", href: "/admin/class-types", icon: Tag, scope: "global" },
  // A Promo Code crosses products, so it gets a page of its own rather than a
  // tab inside one package's editor — unlike a Promotion, which belongs to
  // exactly one product and is edited there (spec-pre-launch-batch.md §11).
  { group: "Config", label: "Promo Codes", href: "/admin/packages/promo-codes", icon: Ticket, scope: "global" },

  // --- Packages (global, shared across locations) ---
  { group: "Packages", label: "Classes", href: "/admin/classes", icon: Layers, scope: "global" },
  { group: "Packages", label: "Private Sessions", href: "/admin/private-sessions", icon: UserRound, scope: "global" },
  { group: "Packages", label: "Corporate", href: "/admin/packages/corporate", icon: Briefcase, scope: "global" },
  // Merch is shop-floor stock, not a schedulable product — both roles manage it,
  // and it has no location (one shelf, both studios hand it over).
  { group: "Packages", label: "Merch", href: "/admin/merch", icon: ShoppingBag, scope: "both" },

  // --- People (members + staff accounts) ---
  // Instructors are managed under Staff → Instructors tab (merged), not a separate item.
  // The page is /admin/customers; the API behind it stays /portal/admin/clients.
  // /admin/clients redirects here (next.config.ts) for old bookmarks.
  { group: "People", label: "Customers", href: "/admin/customers", icon: Users, scope: "both" },
  // Corporate Requests is workspace-AGNOSTIC: no location_id until scheduled, so it is
  // NOT filtered by the workspace switcher (contrast PT Requests above).
  { group: "People", label: "Corporate Requests", href: "/admin/corporate-requests", icon: HandHeart, scope: "both", badgeKey: "corporateRequestsPending" },
  // Admins manage all staff here: invite, edit, change role, archive, delete.
  { group: "People", label: "Staff", href: "/admin/staff", icon: UserCog, scope: "both" },
  // Leave is studio-wide and has no location, so it is not workspace-scoped.
  // The queue holds every staff member's requests, admins' among them, and any
  // admin decides any of them (spec-instructor-leave.md § Access and visibility).
  { group: "People", label: "Leave", href: "/admin/leave", icon: CalendarOff, scope: "both", badgeKey: "leavePending" },
  // An admin's own leave: the same balances, form and history instructors have.
  { group: "People", label: "My leave", href: "/admin/my-leave", icon: CalendarMinus, scope: "both" },

  // --- Settings (location-independent policy + config) ---
  { group: "Settings", label: "Global Policy", href: "/admin/policy", icon: Shield, scope: "global" },
  // What the studio's business documents say: its Business name,
  // the details its Receipts print and their number prefix.
  { group: "Settings", label: "Business details", href: "/admin/business-details", icon: ReceiptText, scope: "global" },
  // PayNow at checkout: on or off, the studio's QR, and its WhatsApp number and message.
  { group: "Settings", label: "PayNow", href: "/admin/paynow-settings", icon: QrCode, scope: "global" },
  // Which of the studio's emails go out: a switch each, locked ones shown.
  { group: "Settings", label: "Emails", href: "/admin/emails", icon: Send, scope: "global" },
  // What the studio sells packages under (Yoga, Pilates).
  { group: "Settings", label: "Entities", href: "/admin/entities", icon: Shapes, scope: "global" },
  { group: "Settings", label: "Features", href: "/admin/feature-flags", icon: ToggleRight, scope: "global" },
];

export const NAV_GROUP_ORDER: NavGroup[] = ["Finance", "Config", "Packages", "People", "Settings"];
