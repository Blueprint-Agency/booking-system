import {
  Building2,
  CalendarCheck,
  ReceiptText,
  Settings,
  ShoppingBag,
  Sprout,
  Ticket,
  UserCircle,
  type LucideIcon,
} from "lucide-react";

export type AccountNavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  isActive: (pathname: string) => boolean;
};

const prefix = (href: string) => (p: string) => p.startsWith(href);

/**
 * The account's sections, in the order the desktop sidebar and the mobile
 * account menu (on `/account`, under "Up next") both list them.
 */
export const ACCOUNT_SECTIONS: AccountNavItem[] = [
  { href: "/account/bookings", label: "My bookings", icon: CalendarCheck, isActive: prefix("/account/bookings") },
  { href: "/account/practice", label: "My activity", icon: Sprout, isActive: prefix("/account/practice") },
  { href: "/account/packages", label: "My packages", icon: Ticket, isActive: prefix("/account/packages") },
  { href: "/account/merch", label: "Merch", icon: ShoppingBag, isActive: prefix("/account/merch") },
  { href: "/account/receipts", label: "Receipts", icon: ReceiptText, isActive: prefix("/account/receipts") },
  { href: "/account/billing-details", label: "Billing details", icon: Building2, isActive: prefix("/account/billing-details") },
  { href: "/account/profile", label: "Profile & security", icon: UserCircle, isActive: prefix("/account/profile") },
  { href: "/account/settings", label: "General settings", icon: Settings, isActive: prefix("/account/settings") },
];
