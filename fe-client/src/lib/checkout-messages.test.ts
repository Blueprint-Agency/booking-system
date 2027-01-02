import test from "node:test";
import assert from "node:assert/strict";
import { checkoutErrorMessage, promoCodeError, promoCodeNotNeeded } from "./checkout-messages.ts";
import { ERROR_CODES } from "./error-codes.ts";

const FALLBACK = "Could not start checkout. Please try again.";
const SG = "Asia/Singapore";

test("PRM-36 a promo code checked too many times in a minute says to wait, and a refused code says why", () => {
  assert.equal(promoCodeError({ error: ERROR_CODES.rate_limited }, SG), "Too many attempts. Wait a minute, then try again.");
  assert.equal(promoCodeError({ message: "This code has expired" }, SG), "This code has expired");
  assert.equal(promoCodeError(null, SG), "Could not validate code. Try again.");
});

test("PAY-25 a full workshop is said in words, never as its code", () => {
  const message = checkoutErrorMessage({ error: ERROR_CODES.workshop_full }, FALLBACK, SG);
  assert.match(message, /full/i);
  assert.doesNotMatch(message, /workshop_full/);
});

test("WSP-17 a workshop refused for a time clash names the booking in the way", () => {
  const clash = {
    booking_id: "b1",
    kind: "class",
    title: "Inversion",
    // 4:00 pm in Singapore, 6:00 pm in Sydney.
    starts_at: "2026-09-30T08:00:00.000Z",
    ends_at: "2026-09-30T09:00:00.000Z",
    location_name: "Riverside",
  };
  assert.equal(
    checkoutErrorMessage({ error: ERROR_CODES.time_clash, clash } as never, FALLBACK, "Asia/Singapore"),
    "You're booked into Inversion at 4:00 pm (Riverside), which overlaps this workshop. You can only be in one place at a time.",
  );
  assert.equal(
    checkoutErrorMessage({ error: ERROR_CODES.time_clash, clash } as never, FALLBACK, "Australia/Sydney"),
    "You're booked into Inversion at 6:00 pm (Riverside), which overlaps this workshop. You can only be in one place at a time.",
  );
  assert.equal(
    checkoutErrorMessage({ error: ERROR_CODES.time_clash }, FALLBACK, "Asia/Singapore"),
    "You're booked into something else during this workshop. You can only be in one place at a time.",
  );
});

test("PAY-25 the server's own sentence wins over the code it came with", () => {
  const message = checkoutErrorMessage(
    { error: ERROR_CODES.part_payment_below_floor, message: "A part payment has to be at least S$1.00." },
    FALLBACK,
    SG,
  );
  assert.equal(message, "A part payment has to be at least S$1.00.");
});

test("PAY-25 the refusals a checkout can meet each get a member-facing sentence", () => {
  const codes = [
    ERROR_CODES.already_booked,
    ERROR_CODES.workshop_not_active,
    ERROR_CODES.workshop_cancelled,
    ERROR_CODES.workshop_not_found,
    ERROR_CODES.workshop_tier_not_found,
    ERROR_CODES.class_package_not_found,
    ERROR_CODES.class_package_not_active,
    ERROR_CODES.pt_package_not_found,
    ERROR_CODES.pt_package_not_active,
    ERROR_CODES.package_archived,
    ERROR_CODES.trial_already_used,
    ERROR_CODES.trial_not_eligible,
    ERROR_CODES.unlimited_requires_location,
    ERROR_CODES.location_required,
    ERROR_CODES.location_not_found,
    ERROR_CODES.pt_bound_requires_instructor,
    ERROR_CODES.merch_not_available,
    ERROR_CODES.merch_not_found,
    ERROR_CODES.checkout_session_busy,
    ERROR_CODES.purchase_not_open,
    ERROR_CODES.purchase_settled,
    ERROR_CODES.part_payment_unavailable,
    ERROR_CODES.cross_location_already_added,
    ERROR_CODES.cross_location_plan_not_live,
    ERROR_CODES.cross_location_requires_unlimited,
    ERROR_CODES.cross_location_nothing_to_charge,
    ERROR_CODES.package_refund_in_progress,
    ERROR_CODES.package_payment_disputed,
    ERROR_CODES.client_package_not_found,
    ERROR_CODES.vendor_timeout,
    ERROR_CODES.rate_limited,
  ];
  for (const code of codes) {
    const message = checkoutErrorMessage({ error: code }, FALLBACK, SG);
    assert.notEqual(message, FALLBACK, `${code} fell back to the generic sentence`);
    assert.doesNotMatch(message, /_/, `${code} came out as a code: ${message}`);
  }
});

test("PAY-25 a code it does not know gets the caller's words, never the raw string", () => {
  assert.equal(checkoutErrorMessage({ error: "internal_error" }, FALLBACK, SG), FALLBACK);
  assert.equal(checkoutErrorMessage({ error: "something_new_on_the_server" }, FALLBACK, SG), FALLBACK);
  assert.equal(checkoutErrorMessage({}, FALLBACK, SG), FALLBACK);
  assert.equal(checkoutErrorMessage(null, FALLBACK, SG), FALLBACK);
});

test("PRM-26 an item that is already free says so instead of taking a promo code; a priced one takes a code", () => {
  assert.match(promoCodeNotNeeded(0) ?? "", /already free/i);
  assert.equal(promoCodeNotNeeded(50), null);
  assert.equal(promoCodeNotNeeded(Number.NaN), null);
});

test("PAY-25 an ended workshop, a corporate package off sale and an instructor who has left are refused in words", () => {
  const said = (error: string) => checkoutErrorMessage({ error }, FALLBACK, SG);
  assert.match(said("workshop_ended"), /has ended/);
  assert.match(said("workshop_not_active"), /no longer open/);
  assert.match(said("corporate_package_not_found"), /couldn't find this package/);
  assert.match(said("corporate_package_not_active"), /isn't on sale/);
  assert.match(said("instructor_not_active"), /Choose another/);
});

test("PAY-25 a message that is itself a code is not printed", () => {
  assert.equal(
    checkoutErrorMessage({ message: "workshop_full" }, FALLBACK, SG),
    checkoutErrorMessage({ error: "workshop_full" }, FALLBACK, SG),
  );
  assert.equal(checkoutErrorMessage({ message: "internal_error" }, FALLBACK, SG), FALLBACK);
});
