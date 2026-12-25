/**
 * A Booking ban, in the member's words. The studio has stopped the member
 * booking for themselves until a moment it set; the server decides
 * (`be/src/services/clients/booking-ban.ts`), says when it ends on `GET /me`,
 * and refuses a booking, a waitlist join, a private session request and a
 * workshop place with `409 booking_banned { banned_until }`.
 *
 * Pure, so each line can be tested. Times are read on the studio's clock.
 */
import { formatClassTime, formatExpiryDate } from "./studio-time.ts";

/** "Fri, 2 Jan 2027, 3:45 pm": with the year, because a ban can last one. */
const banEnd = (until: string, timezone: string) => `${formatExpiryDate(timezone, until)}, ${formatClassTime(timezone, until)}`;

/** Said on the schedule before the member tries, while the ban lasts. */
export function bookingBanNotice(until: string, timezone: string): string {
  return `The studio has paused your bookings until ${banEnd(until, timezone)}. You can still see and cancel what you've already booked.`;
}

/** A booking, join, request or checkout refused `booking_banned`. */
export function bookingBanRefusal(body: unknown, timezone: string): string {
  const until = body && typeof body === "object" ? (body as { banned_until?: unknown }).banned_until : null;
  const when = typeof until === "string" ? ` until ${banEnd(until, timezone)}` : "";
  return `The studio has paused your bookings${when}. Contact the studio if you have a question about this.`;
}

/** The end of the ban while it is still running at `now`, or null. */
export function runningBan(until: string | null | undefined, now: number): string | null {
  return until && Date.parse(until) > now ? until : null;
}
