import { withoutParams } from "./attention";
import type { ApiProfile } from "./customer-profile";
import { workshopPlaceKey } from "./workshop-places";

/** What the customer page shows, as its address says it. Kept pure, away from the page. */

export const CUSTOMER_TABS = ["packages", "bookings", "payments", "account"] as const;
export type CustomerTab = (typeof CUSTOMER_TABS)[number];

const PACKAGES_SHOWN = ["current", "past", "workshops"] as const;
export type PackagesShown = (typeof PACKAGES_SHOWN)[number];

const BOOKINGS_SHOWN = ["upcoming", "history", "cancelled"] as const;
export type BookingsShown = (typeof BOOKINGS_SHOWN)[number];

export interface CustomerView {
  tab: CustomerTab;
  packages: PackagesShown;
  /** Null until somebody picks: then it is whichever list has something in it. */
  bookings: BookingsShown | null;
}

const oneOf = <T extends string>(options: readonly T[], value: string | null): T | null =>
  options.find((o) => o === value) ?? null;

export function parseCustomerView(search: string): CustomerView {
  const params = new URLSearchParams(search);
  const show = params.get("show");
  // Credit history was a tab of its own: it is in each package's dialog now.
  const tab = oneOf(CUSTOMER_TABS, params.get("tab")) ?? "packages";
  return {
    tab,
    packages: (tab === "packages" && oneOf(PACKAGES_SHOWN, show)) || "current",
    bookings: tab === "bookings" ? oneOf(BOOKINGS_SHOWN, show) : null,
  };
}

/**
 * The address once somebody has picked this view. What a plain address opens on
 * goes unsaid, and so does a purchase a link named: coming back to this address
 * is coming back to what was picked since.
 */
export function customerSearch(search: string, view: CustomerView): string {
  const params = new URLSearchParams(withoutParams(search, ["tab", "show", "purchase", "booking"]));
  if (view.tab !== "packages") params.set("tab", view.tab);
  if (view.tab === "packages" && view.packages !== "current") params.set("show", view.packages);
  if (view.tab === "bookings" && view.bookings) params.set("show", view.bookings);
  const said = params.toString();
  return said ? `?${said}` : "";
}

/** An address from when Credit history was a tab: it opens the package whose history that tab showed. */
export const asksForCreditHistory = (search: string): boolean => new URLSearchParams(search).get("tab") === "credits";

/** Upcoming, unless only what has been held has anything in it. */
export const bookingsShown = (
  asked: BookingsShown | null,
  profile: Pick<ApiProfile, "upcoming_bookings" | "past_bookings">,
): BookingsShown =>
  asked ?? (profile.upcoming_bookings.length > 0 || profile.past_bookings.length === 0 ? "upcoming" : "history");

/** What a dialog on the page is open on. Held by id, so it shows the figures last read. */
export interface Opened {
  kind: "package" | "workshop" | "payment" | "part_paid" | "paynow" | "booking";
  id: string;
}

export interface Found {
  view: Partial<CustomerView>;
  /** Null when the page can say no more than which tab it is under. */
  open: Opened | null;
}

/**
 * Where a purchase a link names is on the page. One that is on none of its
 * lists is money with nothing standing for it, which only Payments shows; null
 * when there are no payments either, and the page opens as usual.
 */
export function findPurchase(
  profile: Pick<ApiProfile, "packages" | "past_packages" | "workshop_purchases" | "open_purchases" | "payments">,
  wanted: string,
): Found | null {
  for (const [list, shown] of [[profile.packages, "current"], [profile.past_packages, "past"]] as const) {
    const p = list.find((x) => x.purchase_id === wanted);
    if (p) return { view: { tab: "packages", packages: shown }, open: { kind: "package", id: p.id } };
  }
  const place = profile.workshop_purchases.find((w) => workshopPlaceKey(w) === wanted);
  if (place) return { view: { tab: "packages", packages: "workshops" }, open: { kind: "workshop", id: place.booking_id } };
  if (profile.open_purchases.some((p) => p.id === wanted)) return { view: {}, open: { kind: "part_paid", id: wanted } };
  if (profile.payments.length === 0) return null;
  const paid = profile.payments.find((p) => p.sale_refund?.purchase_id === wanted);
  return { view: { tab: "payments" }, open: paid ? { kind: "payment", id: paid.id } : null };
}
