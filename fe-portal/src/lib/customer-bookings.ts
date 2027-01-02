import { creditKept } from "./cancellations";
import { sourceBadge } from "./class-seats";
import type { ApiBooking, ApiCancelledBooking, ApiProfile } from "./customer-profile";
import { formatDate } from "./formatters";
import type { StatusKey } from "./status";

/** A customer's booking in the words their page uses. */

export const atTime = (timezone: string, iso: string, pattern: string) =>
  formatDate(timezone, iso, pattern).replace(/(AM|PM)/, (m) => m.toLowerCase());

export function bookingTitle(b: Pick<ApiBooking, "kind" | "session_type" | "tier_name" | "title">): string {
  if (b.kind === "pt") return b.session_type === "2on1" ? "Private session (2-on-1)" : "Private session";
  if (b.kind === "workshop") return b.tier_name ? `${b.title ?? "Workshop"}, ${b.tier_name}` : (b.title ?? "Workshop");
  return b.title ?? "Class";
}

/** "Vinyasa Flow on Tue 6 Oct, 7:00am": the cancel dialog's line under its title. */
export function bookingWhat(timezone: string, b: ApiBooking): string {
  const when = b.starts_at ? ` on ${atTime(timezone, b.starts_at, "EEE d MMM, h:mma")}` : "";
  return `${bookingTitle(b)}${when}`;
}

/** A request withdrawn or expired before it was ever scheduled has no time. */
export const bookingWhen = (timezone: string, b: Pick<ApiBooking, "starts_at">): string =>
  b.starts_at ? atTime(timezone, b.starts_at, "EEE d MMM yyyy, h:mma") : "Not scheduled";

/**
 * How a booking that has been held ended, in the words the front desk uses.
 * Cancellations have a list of their own.
 */
export function bookingOutcome(b: Pick<ApiBooking, "state" | "check_in_state">): StatusKey {
  if (b.check_in_state === "attended") return "attended";
  if (b.state === "no_show" || b.check_in_state === "no_show") return "noShow";
  // In the past, still confirmed and never marked attended.
  return "notMarked";
}

/**
 * What paid for it: "Bundle of 20, 1 credit", or ClassPass. An Unlimited Plan
 * spends no credit, so it is the name alone; null when nothing is recorded.
 */
export function paidWith(b: Pick<ApiBooking, "kind" | "source" | "package_name" | "credits_used">): string | null {
  const spent = b.credits_used ? `${b.credits_used} ${b.kind === "pt" ? "session" : "credit"}${b.credits_used === 1 ? "" : "s"}` : null;
  return [b.package_name ?? sourceBadge(b.source), b.package_name && spent].filter(Boolean).join(", ") || null;
}

export type AnyBooking = ApiBooking | ApiCancelledBooking;

/** A withdrawn private-session request never had a booking, so it is known by the request. */
export const bookingKey = (b: AnyBooking): string =>
  b.booking_id ?? ("pt_request_id" in b ? b.pt_request_id : null) ?? "";

export const isCancelled = (b: AnyBooking): b is ApiCancelledBooking => "outcome_line" in b;

/** Whether cancelling it cost them the credit. */
export const keptCredit = (b: ApiCancelledBooking): boolean => creditKept(b);

/** The booking a dialog is open on, wherever it now is: one just cancelled has moved to another list. */
export function findBooking(
  profile: Pick<ApiProfile, "upcoming_bookings" | "past_bookings" | "cancelled_bookings">,
  key: string,
): { booking: AnyBooking; upcoming: boolean } | null {
  const same = (b: AnyBooking) => bookingKey(b) === key;
  const cancelled = profile.cancelled_bookings.find(same);
  if (cancelled) return { booking: cancelled, upcoming: false };
  const upcoming = profile.upcoming_bookings.find(same);
  if (upcoming) return { booking: upcoming, upcoming: true };
  const past = profile.past_bookings.find(same);
  return past ? { booking: past, upcoming: false } : null;
}
