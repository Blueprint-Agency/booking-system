import test from "node:test";
import assert from "node:assert/strict";
import {
  isGiftRefund,
  paymentStatus,
  REFUND_PROCESSING_LABEL,
  refundActionLabel,
  refundEffects,
  refundFailureMessage,
  refundIntro,
  refundIssuedMessage,
  refundProgressStatus,
  refundProgressTag,
  refundReplyToast,
  splitPaymentLines,
  unfinishedRefundSgd,
  type PaymentStanding,
} from "./refund-copy";
import { STATUS } from "./status";

/** A payment's status as the page draws it. */
const shownStatus = (p: PaymentStanding) => STATUS[paymentStatus(p)];

test("RFD-13 every refund refusal has a staff-facing message and none shows an HTTP status", () => {
  const codes = [
    "already_refunded",
    "purchase_not_refundable",
    "purchase_not_open",
    "refund_processing",
    "package_payment_disputed",
  ];
  for (const code of codes) {
    const msg = refundFailureMessage({ error: code });
    assert.ok(msg.length > 0, code);
    assert.doesNotMatch(msg, /HTTP|\d{3}/, `${code} reads as words, not a status code`);
  }
  assert.equal(refundFailureMessage({ error: "already_refunded" }), "This purchase has already been refunded.");
  assert.equal(
    refundFailureMessage({ error: "purchase_not_refundable" }),
    "Nothing was paid online for this, so there's nothing to refund.",
  );
});

test("RFD-82 a Refund of something no longer there says so, not to check the payment in Stripe", () => {
  for (const [code, what] of [
    ["client_package_not_found", /package/],
    ["workshop_booking_not_found", /workshop booking/],
    ["purchase_not_found", /purchase/],
  ] as const) {
    const msg = refundFailureMessage({ error: code });
    assert.match(msg, what, code);
    assert.match(msg, /nothing to refund/, code);
    assert.doesNotMatch(msg, /Stripe|HTTP|\d{3}/, code);
  }
});

test("RFD-22 a Refund held back while the member's payment is still landing tells the admin to wait, not to check Stripe", () => {
  const msg = refundFailureMessage({ error: "checkout_session_busy" });
  assert.match(msg, /paying towards this purchase/);
  assert.match(msg, /try again/i);
  assert.doesNotMatch(msg, /HTTP|\d{3}/);
});

test("a refund that failed for no named reason still says where to look, without a status code", () => {
  const msg = refundFailureMessage({ error: "internal_error" });
  assert.doesNotMatch(msg, /HTTP|500/);
  assert.match(msg, /Stripe/);
  assert.doesNotMatch(refundFailureMessage(null), /HTTP/);
});

test("RFD-11 a Refund that stopped part-way is a warning that some of it may have gone through", () => {
  const toast = refundReplyToast("package", { complete: false, requested_count: 1, covered_payment_count: 2 });
  assert.equal(toast.tone, "warning");
  assert.match(toast.message, /^Some of this refund may have gone through\./);
  assert.match(toast.message, /Check Stripe before you try again\./);
  assert.match(toast.message, /1 of 2 payments/);
  assert.deepEqual(refundProgressTag("incomplete"), { label: "Refund incomplete", tone: "error" });
});

test("a finished Refund is a success, led by the backend's own line when it sends one", () => {
  const done = { complete: true, requested_count: 2, covered_payment_count: 2 };
  assert.deepEqual(refundReplyToast("package", done), {
    tone: "success",
    message: "Refund issued. The package is voided once Stripe confirms.",
  });
  assert.equal(
    refundReplyToast("unfinished", done, "2 payments returned, totalling S$120.00").message,
    "2 payments returned, totalling S$120.00. Refund issued. The purchase closes once Stripe confirms.",
  );
});

test("RFD-100 money the studio took itself, cash included, is for the admin to give back, and never waits for Stripe", () => {
  assert.match(refundIntro(true), /you send the full amount back yourself, by PayNow or bank transfer, in cash or on your card machine/);
  const reply = { complete: true, requested_count: 1, covered_payment_count: 1, by_hand: true };
  const said = [refundIntro(true), refundReplyToast("package", reply).message].join(" ");
  assert.doesNotMatch(said, /Stripe/);
});

test("RFD-55 taking back a gift promises no money and never waits for Stripe", () => {
  const facts = {
    kind: "package",
    amountSgd: "0.00",
    crossLocationPaidSgd: "0.00",
    includesAddOn: true,
    upcomingBookingCount: 1,
    promoCode: null,
  } as const;
  const said = [
    refundIntro(false, isGiftRefund(facts)),
    ...refundEffects(facts),
    refundReplyToast("package", { complete: true, requested_count: 0, covered_payment_count: 0, by_hand: false }).message,
  ];
  assert.equal(said.length, 4);
  assert.doesNotMatch(said.join(" "), /Stripe|goes back|S\$/);
  assert.equal(isGiftRefund({ ...facts, amountSgd: "10.00" }), false);
});

test("RFD-92 taking back a workshop place given free says so, promises no money and never waits for Stripe", () => {
  const facts = { kind: "workshop", amountSgd: "0.00", promoCode: null } as const;
  const said = [
    refundActionLabel({ gift: true }),
    refundIntro(false, isGiftRefund(facts)),
    ...refundEffects(facts),
    refundReplyToast("workshop", { complete: true, requested_count: 0, covered_payment_count: 0, by_hand: false }).message,
  ];
  assert.deepEqual(said.slice(2), [
    "Their place on the workshop is cancelled.",
    "Gift taken back. Its Receipt is marked refunded.",
  ]);
  assert.equal(said[0], "Take back gift…");
  assert.doesNotMatch(said.join(" "), /Stripe|goes back|S\$|package/);
  assert.equal(isGiftRefund({ ...facts, amountSgd: "80.00" }), false);
});

test("MRC-21 Merch given free is badged Gift, and taking it back promises no money and never waits for Stripe", () => {
  const facts = { kind: "sale", amountSgd: "0.00", sold: "merch" } as const;
  const said = [
    refundIntro(false, isGiftRefund(facts)),
    ...refundEffects(facts),
    refundReplyToast("sale", { complete: true, requested_count: 0, covered_payment_count: 0, by_hand: false }).message,
  ];
  assert.deepEqual(said.slice(1), ["The sale and its Receipt are marked refunded.", "Gift taken back. Its Receipt is marked refunded."]);
  assert.doesNotMatch(said.join(" "), /Stripe|goes back|S\$|package|workshop/);
  assert.equal(isGiftRefund({ ...facts, amountSgd: "45.00" }), false);
  for (const status of ["succeeded", "refunded"] as const) {
    assert.deepEqual(shownStatus({ status, refund_processing: false, gift: true }), { label: "Gift", tone: "grey" });
  }
});

test("RFD-84 an unfinished purchase's Refund names what is left to give back, not what was paid", () => {
  assert.equal(unfinishedRefundSgd({ paid_sgd: "100.00", refund_amount_sgd: "75.00" }), "75.00");
  assert.equal(unfinishedRefundSgd({ paid_sgd: "100.00" }), "100.00", "a server not yet redeployed");
});

test("the toast after issuing a Refund names Stripe, not 'the provider'", () => {
  for (const kind of ["package", "workshop", "unfinished", "sale"] as const) {
    const msg = refundIssuedMessage(kind);
    assert.match(msg, /Stripe/);
    assert.doesNotMatch(msg, /provider/i);
  }
});

test("a purchase paid in two payments says two refunds will show, not two cards", () => {
  const [head, detail] = splitPaymentLines(2);
  assert.equal(head, "This was paid in 2 payments, so 2 refunds will show on the statement.");
  assert.doesNotMatch(`${head} ${detail}`, /cards/);
});

test("RFD-12 the Refund dialog names the amount and everything the Refund undoes", () => {
  const lines = refundEffects({
    kind: "package",
    amountSgd: "260.00",
    crossLocationPaidSgd: "60.00",
    includesAddOn: true,
    upcomingBookingCount: 2,
    promoCode: "LAUNCH10",
  });
  assert.deepEqual(lines, [
    "S$260.00 goes back to the customer, including the Cross-Location Add-On (S$60.00).",
    "The package stops covering bookings.",
    "Their 2 upcoming bookings on it are cancelled.",
    "Promo Code LAUNCH10 is freed, so they can use it again.",
  ]);
});

test("an Add-On bought separately is said to end, not to be refunded", () => {
  const [amount, , , addOn] = refundEffects({
    kind: "package",
    amountSgd: "200.00",
    crossLocationPaidSgd: "60.00",
    includesAddOn: false,
    upcomingBookingCount: 0,
    promoCode: null,
  });
  assert.equal(amount, "S$200.00 goes back to the customer.");
  assert.match(addOn!, /Cross-Location Add-On .* ends with the package and is not refunded/);
});

test("a package with nothing booked ahead says so rather than promising cancellations", () => {
  const lines = refundEffects({
    kind: "package",
    amountSgd: "90.00",
    crossLocationPaidSgd: null,
    includesAddOn: null,
    upcomingBookingCount: 0,
    promoCode: null,
  });
  assert.ok(lines.includes("Nothing is booked on it yet, so no bookings are cancelled."));
  assert.ok(!lines.some((l) => /Promo Code|Add-On/.test(l)));
});

test("RFD-90 refunding a workshop the member attended, or was a no-show for, does not say the place is cancelled", () => {
  const lines = refundEffects({ kind: "workshop", amountSgd: "120.00", promoCode: null, placeKept: true });
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /stays on record/);
  assert.doesNotMatch(lines.join(" "), /cancel/i);
});

test("a workshop Refund cancels the place; an unfinished purchase cancels nothing", () => {
  const workshop = refundEffects({ kind: "workshop", amountSgd: "120.00", promoCode: null });
  assert.deepEqual(workshop, [
    "S$120.00 goes back to the customer.",
    "Their place on the workshop is cancelled.",
  ]);
  const unfinished = refundEffects({ kind: "unfinished", amountSgd: "50.00", promoCode: null });
  assert.equal(unfinished[0], "S$50.00 goes back to the customer.");
  assert.match(unfinished[1]!, /Nothing was ever issued on it/);
});

test("RFD-58 refunding an Add-On or a corporate package says what else it undoes; Merch has nothing else", () => {
  const lines = (sold: "merch" | "corporate_package" | "cross_location_add_on") =>
    refundEffects({ kind: "sale", amountSgd: "60.00", sold });
  assert.deepEqual(lines("merch"), ["S$60.00 goes back to the customer.", "The sale and its Receipt are marked refunded."]);
  assert.match(lines("cross_location_add_on")[1]!, /covers its home studio only again/);
  assert.match(lines("corporate_package")[1]!, /cancel it yourself/);
});

test("RFD-64 a payment's badge says it is disputed, lost to a dispute, or part refunded, and a Refund on its way comes first", () => {
  const paid = { status: "succeeded", refund_processing: false } as const;
  assert.deepEqual(shownStatus(paid), { label: "Paid", tone: "green" });
  assert.deepEqual(shownStatus({ ...paid, free: true }), { label: "Free", tone: "grey" });
  assert.deepEqual(shownStatus({ ...paid, dispute: "open" }), { label: "Payment disputed", tone: "amber" });
  assert.equal(shownStatus({ ...paid, dispute: "open", refund_processing: true }).label, "Refund processing");
  assert.deepEqual(shownStatus({ ...paid, part_refunded_sgd: "25.00" }), { label: "Part refunded", tone: "red" });
  // Lost for part of it: the payment still stands, less that part.
  assert.equal(shownStatus({ ...paid, dispute: "lost", part_refunded_sgd: "25.00" }).label, "Part refunded");
  assert.deepEqual(shownStatus({ ...paid, status: "refunded", dispute: "lost" }), { label: "Lost to dispute", tone: "red" });
  assert.deepEqual(shownStatus({ ...paid, status: "refunded", part_refunded_sgd: "25.00" }), { label: "Refunded", tone: "red" });
});

test("a pending Refund has one label everywhere, and nothing in flight has none", () => {
  assert.equal(REFUND_PROCESSING_LABEL, "Refund processing");
  assert.deepEqual(refundProgressTag("processing"), { label: "Refund processing", tone: "warning" });
  assert.equal(refundProgressTag("none"), null);
  // A page that draws the status itself says the same words.
  for (const progress of ["processing", "incomplete"] as const) {
    assert.equal(STATUS[refundProgressStatus(progress)!].label, refundProgressTag(progress)!.label);
  }
  assert.equal(refundProgressStatus("none"), null);
});
