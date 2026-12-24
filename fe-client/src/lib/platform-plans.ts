/**
 * The platform's published price list, for the product page on the bare root
 * domain. Ringgit, whole numbers. A yearly plan is billed once, and `yearly` is
 * that bill.
 */
export interface PlatformPlan {
  name: string;
  /** Null is priced by quote. */
  price: { monthly: number; yearly: number } | null;
  locations: string;
  audience: string;
  buildsOn: string | null;
  features: readonly string[];
}

export type BillingPeriod = "monthly" | "yearly";

export const PLATFORM_PLANS: readonly PlatformPlan[] = [
  {
    name: "Solo",
    price: { monthly: 149, yearly: 1490 },
    locations: "One location",
    audience: "Freelance teachers and single-room studios.",
    buildsOn: null,
    features: [
      "One staff account",
      "Unlimited classes, bookings and members",
      "Credit bundles and unlimited memberships",
      "Workshops with tiered pricing",
      "Card and PayNow checkout",
      "QR check-in and attendance",
    ],
  },
  {
    name: "Studio",
    price: { monthly: 549, yearly: 5490 },
    locations: "Up to two locations",
    audience: "Studios with a teaching team and more than one room.",
    buildsOn: "Solo",
    features: [
      "Unlimited staff accounts",
      "Room assignment",
      "Leave requests and approvals",
      "Instructor pay, session by session",
      "Private sessions, 1-on-1 and 2-on-1",
      "Merch store, up to 100 products",
    ],
  },
  {
    name: "Group",
    price: { monthly: 1499, yearly: 14990 },
    locations: "Up to five locations",
    audience: "Several studios that need one set of numbers.",
    buildsOn: "Studio",
    features: ["Unlimited merch products", "CSV export", "Priority support"],
  },
  {
    name: "Enterprise",
    price: null,
    locations: "Unlimited locations",
    audience: "Franchise networks and larger groups.",
    buildsOn: "Group",
    features: [
      "One flat price for every location",
      "Onboarding and data migration",
      "A written response-time SLA",
    ],
  },
];

/** What a plan works out to each month, to the nearest ringgit. */
export function monthlyPrice(
  price: NonNullable<PlatformPlan["price"]>,
  period: BillingPeriod,
): number {
  return period === "monthly" ? price.monthly : Math.round(price.yearly / 12);
}

/** 5490 → "RM 5,490". */
export function ringgit(amount: number): string {
  return `RM ${amount.toLocaleString("en-MY")}`;
}
