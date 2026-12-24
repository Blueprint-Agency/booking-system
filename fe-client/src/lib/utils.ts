import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Money as every screen states it: `S$1,234`, never a bare `$` (which is what
 * `Intl`'s own SGD style prints in this locale). Whole dollars stay
 * whole; cents are shown when present so a S$30.50 price never renders as S$31
 * (the card price must match what Stripe charges).
 */
export function formatSgd(price: string | number): string {
  const n = typeof price === "string" ? Number(price) : price;
  if (Number.isNaN(n)) return "S$0";
  // A fixed locale: the runtime's default is the server's on the server and the
  // browser's on the client, and "1.234,5" vs "1,234.5" is a hydration mismatch.
  return `S$${n.toLocaleString("en-SG", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Human label for a package Duration, which is whole calendar months. The
 * label is not derived from days: dividing by 30 guesses at months, and the
 * catalogue's 365-day "12-Month Unlimited" would render as "365 days".
 */
export function formatDurationMonths(months: number): string {
  return `${months} month${months === 1 ? "" : "s"}`;
}
