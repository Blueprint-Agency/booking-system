import { ERROR_CODES, type ErrorCode } from "./error-codes.ts";
import { NO_ONLINE_PAYMENTS } from "./online-payments-rule.ts";
import { clashFromBody, clashWhat } from "./clash.ts";
import { bookingBanRefusal } from "./booking-ban.ts";

/**
 * A refused checkout, in words.
 *
 * The backend writes the sentence itself where only it can — a Part Payment
 * amount checked against a balance it owns — and sends it as `message`. Every
 * other refusal arrives as a bare code, and printing that code is how a member
 * came to read `workshop_full` under the buy button. So: the server's sentence
 * first, then ours for a code we know, then the caller's fallback. Never the
 * code.
 *
 * Pure, so it is testable without a browser.
 */
export type CheckoutErrorBody = { error?: string; message?: string } | null | undefined;

/**
 * What stands in the Promo Code box's place when there is no price for a code
 * to reduce (a free trial, a Promotion that took the price to zero), so a typed
 * code is never quietly ignored. Null shows the box. The price is the item's
 * own: an Add-On beside it is money a code never reaches.
 */
export function promoCodeNotNeeded(itemPriceCents: number): string | null {
  return itemPriceCents === 0 ? "This is already free, so you don't need a promo code." : null;
}

/**
 * Why a package sold with one instructor can't be bought when the studio offers
 * nobody: `reason` where the picker would be, `label` on the Pay button.
 */
export const NO_INSTRUCTOR_OFFERED = {
  reason:
    "No instructor is taking private sessions right now, so you can't buy this package yet. Contact the studio to find out when you can.",
  label: "No instructor available right now",
};

const MESSAGES: Partial<Record<ErrorCode, string>> = {
  [ERROR_CODES.workshop_full]: "This workshop is full.",
  [ERROR_CODES.already_booked]: "You're already booked on this workshop.",
  [ERROR_CODES.workshop_not_active]: "This workshop is no longer open for booking.",
  [ERROR_CODES.workshop_ended]: "This workshop has ended.",
  [ERROR_CODES.workshop_cancelled]: "This workshop has been cancelled.",
  [ERROR_CODES.workshop_not_found]: "We couldn't find this workshop. It may have been removed.",
  [ERROR_CODES.workshop_tier_not_found]: "That option isn't available any more. Pick another one.",
  [ERROR_CODES.class_package_not_found]: "We couldn't find this package. It may have been removed.",
  [ERROR_CODES.pt_package_not_found]: "We couldn't find this package. It may have been removed.",
  [ERROR_CODES.class_package_not_active]: "This package isn't on sale any more.",
  [ERROR_CODES.pt_package_not_active]: "This package isn't on sale any more.",
  [ERROR_CODES.corporate_package_not_found]: "We couldn't find this package. It may have been removed.",
  [ERROR_CODES.corporate_package_not_active]: "This package isn't on sale any more.",
  [ERROR_CODES.package_archived]: "This package isn't on sale any more.",
  [ERROR_CODES.trial_already_used]: "You've already used your trial.",
  [ERROR_CODES.trial_not_eligible]: "The trial is for new members only.",
  [ERROR_CODES.unlimited_requires_location]: "Choose your home studio to continue.",
  [ERROR_CODES.location_required]: "Choose your home studio to continue.",
  [ERROR_CODES.location_not_found]: "That studio isn't available. Choose another one.",
  [ERROR_CODES.pt_bound_requires_instructor]: "Choose your instructor to continue.",
  [ERROR_CODES.instructor_required]: "Choose your instructor to continue.",
  [ERROR_CODES.instructor_not_active]: "That instructor isn't available any more. Choose another one.",
  [ERROR_CODES.merch_not_available]: "This item isn't on sale any more.",
  [ERROR_CODES.merch_not_found]: "This item isn't on sale any more.",
  [ERROR_CODES.billing_details_required]: "Choose the billing details this purchase is billed to.",
  [ERROR_CODES.billing_details_not_found]: "Those billing details aren't saved any more. Choose another set.",
  [ERROR_CODES.checkout_session_busy]:
    "A payment for this is already in progress. Give it a minute, then try again.",
  [ERROR_CODES.purchase_not_open]: "This purchase isn't waiting on a payment any more.",
  [ERROR_CODES.purchase_settled]: "This purchase is already paid in full.",
  [ERROR_CODES.purchase_not_found]: "We couldn't find this purchase.",
  [ERROR_CODES.part_payment_unavailable]: "This studio doesn't take part payments. Pay the whole amount instead.",
  [ERROR_CODES.part_payment_invalid]: "Enter a valid amount to pay now.",
  [ERROR_CODES.part_payment_below_floor]: "That amount is below the smallest part payment.",
  [ERROR_CODES.part_payment_exceeds_balance]: "That's more than you owe. Enter a smaller amount.",
  [ERROR_CODES.part_payment_remainder_too_small]:
    "That would leave too little to pay by card later. Pay the whole amount instead.",
  [ERROR_CODES.cross_location_already_added]: "This plan already covers every location.",
  [ERROR_CODES.cross_location_plan_not_live]: "The add-on needs a current unlimited plan to attach to.",
  [ERROR_CODES.cross_location_requires_unlimited]: "The add-on is only for unlimited plans.",
  [ERROR_CODES.package_refund_in_progress]: "This plan is being refunded, so you can't buy an add-on for it.",
  [ERROR_CODES.package_payment_disputed]:
    "The payment for this plan is being disputed with your bank, so you can't buy an add-on for it.",
  [ERROR_CODES.cross_location_nothing_to_charge]: "Your plan has no time left to add other locations to.",
  [ERROR_CODES.client_package_not_found]: "We couldn't find that plan on your account.",
  [ERROR_CODES.promo_code_invalid]: "That code can't be used on this purchase.",
  [ERROR_CODES.payments_not_configured]: NO_ONLINE_PAYMENTS,
  [ERROR_CODES.vendor_timeout]: "The payment service didn't answer in time. Please try again.",
  [ERROR_CODES.rate_limited]: "Too many attempts. Wait a minute, then try again.",
  [ERROR_CODES.too_many_requests]: "Too many attempts. Wait a minute, then try again.",
};

/** Looks like a code rather than a sentence — `workshop_full`, not "It's full." */
const isCode = (text: string) => /^[a-z0-9_]+$/.test(text);

export function checkoutErrorMessage(body: CheckoutErrorBody, fallback: string, timezone: string): string {
  if (!body) return fallback;
  const sentence = body.message?.trim();
  if (sentence && !isCode(sentence)) return sentence;
  const code = body.error ?? sentence;
  // A workshop day overlaps a booking the member holds: name it.
  if (code === ERROR_CODES.time_clash) {
    const clash = clashFromBody(body);
    return clash
      ? `You're booked into ${clashWhat(clash, timezone)}, which overlaps this workshop. You can only be in one place at a time.`
      : "You're booked into something else during this workshop. You can only be in one place at a time.";
  }
  if (code === ERROR_CODES.booking_banned) return bookingBanRefusal(body, timezone);
  return (code && MESSAGES[code as ErrorCode]) || fallback;
}

/** Why the Promo Code box did not take a code: a refusal of the code, or of the check itself. */
export function promoCodeError(body: CheckoutErrorBody, timezone: string): string {
  return checkoutErrorMessage(body, "Could not validate code. Try again.", timezone);
}
