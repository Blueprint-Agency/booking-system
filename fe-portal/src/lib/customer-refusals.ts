import { ApiError } from "./api";
import { MAX_PACKAGE_BALANCE } from "./package-balance";
import { REFUND_REFUSALS } from "./refund-refusals";

/**
 * The backend's refusals for the customer page, in words an admin can act on. Every one
 * of them names a rule they can satisfy — which package, which member, which
 * address — and none of them re-derives the rule here: the backend decides, and
 * this only says so. Anything not listed falls back to the status code.
 */
const REFUSALS: Record<string, string> = {
  package_touched:
    "A class this package paid for has already been held, so it cannot be removed. Adjust the balance or the expiry instead.",
  package_has_live_bookings:
    "This package still has a booking on it. Cancel that booking, then remove the package.",
  not_complimentary:
    "Only a free package with no sale behind it can be removed. Refund this one instead.",
  trial_already_used: "This member has already had this kind of trial, so another can't be added.",
  unlimited_requires_location: "An unlimited plan needs a home studio.",
  pt_bound_requires_instructor:
    "This PT package's sessions go to one instructor — pick who.",
  class_package_not_active: "That package is no longer on sale. Reload the page and pick another.",
  pt_package_not_active: "That PT package is no longer on sale. Reload the page and pick another.",
  merch_not_available: "That item is no longer on sale. Close this form and open it again.",
  merch_not_found: "That item is no longer there. Close this form and open it again.",
  instructor_not_active: "That instructor can't be chosen for PT sessions. Reload the page and pick another.",
  workshop_full: "That workshop has just filled up, so their place was not booked.",
  already_booked: "They already have a place in this workshop.",
  workshop_ended: "That workshop has ended. Pick another.",
  workshop_not_active: "That workshop has been cancelled. Pick another.",
  workshop_not_found: "That workshop is no longer there. Close this form and open it again.",
  workshop_tier_not_found: "That tier is no longer on the workshop. Close this form and open it again.",
  location_not_found: "That studio is no longer there. Reload the page and pick another.",
  home_location_plan_not_live: "This plan has ended, so its home studio can't be changed.",
  home_location_unchanged: "That is already this plan's home studio.",
  email_in_use: "Another member of this studio already uses that email.",
  email_unchanged: "That is already this member's email.",
  client_blocked: "This member is blocked. Unblock them first.",
  name_required: "A name is required.",
  phone_required: "A phone number is required.",
  balance_too_large: `A package can hold at most ${MAX_PACKAGE_BALANCE.toLocaleString("en-SG")} credits or sessions.`,
  balance_cannot_go_negative: "That is more than this package has left. A balance can't go below 0.",
  balance_unchanged: "This package already has that balance. Reload the page to see it.",
  package_voided: "This package has been refunded, so it can no longer be changed.",
  booking_attended:
    "They're already marked attended for this class. If that was a mistake, undo it on the roster first.",
  not_cancellable: "This booking is no longer booked — it may already have been cancelled.",
  ...REFUND_REFUSALS,
};

/** Why an edit on the customer page did not save. */
export function customerEditFailure(err: unknown): string {
  const body =
    err instanceof ApiError && err.body && typeof err.body === "object"
      ? (err.body as { error?: unknown; message?: unknown })
      : {};
  const code = body.error !== undefined ? String(body.error) : "";
  return (
    REFUSALS[code] ??
    // A refusal the page has no sentence for may carry the server's own.
    (body.message !== undefined ? String(body.message) : null) ??
    (err instanceof ApiError ? `Update failed (HTTP ${err.status}).` : "Update failed.")
  );
}
