import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import {
  decidedLine,
  alreadyRefunded,
  checkoutSummary,
  decisionTag,
  filterDecided,
  messagePreview,
  paymentParam,
  paynowFailureMessage,
  refundedHere,
  saidPaidAt,
  undoable,
  type PaynowPayment,
} from "./paynow";
import { refundIntro, refundReplyToast } from "./refund-copy";

test("RFD-83 undoing or refunding a PayNow payment refunded elsewhere says it is already refunded, and any other failure keeps its own words", () => {
  const refunded = new ApiError(409, { error: "already_refunded" });
  assert.equal(alreadyRefunded(refunded), true);
  assert.equal(paynowFailureMessage(refunded, "fallback"), "This purchase has already been refunded.");

  const inUse = new ApiError(409, { error: "paynow_undo_refused", message: "Refund it instead." });
  assert.equal(alreadyRefunded(inUse), false);
  assert.equal(paynowFailureMessage(inUse, "fallback"), "Refund it instead.");
  assert.equal(alreadyRefunded(new TypeError("Failed to fetch")), false);
  assert.equal(paynowFailureMessage(new TypeError("Failed to fetch"), "fallback"), "fallback");
});

test("PAY-98 a payment is refunded from the PayNow page only where nothing else refunds it, and only once", () => {
  assert.equal(refundedHere({ kind: "merch", status: "confirmed", refunded: false }), true);
  assert.equal(refundedHere({ kind: "corporate_package", status: "confirmed", refunded: false }), true);
  assert.equal(refundedHere({ kind: "class_package", status: "confirmed", refunded: false }), false);
  assert.equal(refundedHere({ kind: "workshop", status: "confirmed", refunded: false }), false);
  assert.equal(refundedHere({ kind: "merch", status: "confirmed", refunded: true }), false);
  assert.equal(refundedHere({ kind: "merch", status: "rejected", refunded: false }), false);
});

test("PAY-111 Undo is offered on a confirmed payment not refunded since, and never on an Add-On", () => {
  assert.equal(undoable({ kind: "class_package", status: "confirmed", refunded: false }), true);
  assert.equal(undoable({ kind: "merch", status: "confirmed", refunded: false }), true);
  assert.equal(undoable({ kind: "class_package", status: "confirmed", refunded: true }), false);
  assert.equal(undoable({ kind: "class_package", status: "rejected", refunded: false }), false);
  assert.equal(undoable({ kind: "cross_location_add_on", status: "confirmed", refunded: false }), false);
});

test("PAY-98 each decision reads as what happened", () => {
  assert.equal(decisionTag({ status: "confirmed", refunded: false }).label, "Confirmed");
  assert.equal(decisionTag({ status: "confirmed", refunded: true }).label, "Refunded");
  assert.equal(decisionTag({ status: "rejected", refunded: false }).label, "Not received");
  assert.equal(decisionTag({ status: "cancelled", refunded: false }).label, "Cancelled by customer");
});

test("PAY-133 past payments are narrowed by customer or item, and by what was decided, refunded ones apart from confirmed", () => {
  const payment = (id: string, over: Partial<PaynowPayment>): PaynowPayment => ({
    id,
    kind: "class_package",
    item_name: "10 Class Pack",
    amount_sgd: "280.00",
    status: "confirmed",
    refunded: false,
    client_id: id,
    client_name: "Dev",
    client_email: "dev@northwind.test",
    client_phone: null,
    submitted_at: null,
    decided_at: null,
    decided_by_name: null,
    reject_reason: null,
    ...over,
  });
  const all = [
    payment("confirmed", {}),
    payment("refunded", { refunded: true, item_name: "Yoga mat" }),
    payment("rejected", { status: "rejected", client_name: "Nia" }),
    payment("cancelled", { status: "cancelled" }),
  ];
  const ids = (q: string, decision: "" | "confirmed" | "rejected" | "refunded" | "cancelled") =>
    filterDecided(all, { q, decision }).map((p) => p.id);
  assert.deepEqual(ids("", ""), ["confirmed", "refunded", "rejected", "cancelled"]);
  for (const decision of ["confirmed", "refunded", "rejected", "cancelled"] as const) assert.deepEqual(ids("", decision), [decision]);
  assert.deepEqual(ids(" nia ", ""), ["rejected"]);
  assert.deepEqual(ids("MAT", ""), ["refunded"]);
  assert.deepEqual(ids("mat", "confirmed"), []);
});

test("PAY-133 when a customer says they paid reads as today or yesterday on the studio's clock, and as a day before that", () => {
  const zone = "Asia/Singapore";
  // 00:30 on 2 January at the studio, still the 1st in UTC.
  const now = Date.parse("2027-01-01T16:30:00Z");
  assert.equal(saidPaidAt(zone, "2027-01-01T16:05:00Z", now), "Today, 12:05am");
  assert.equal(saidPaidAt(zone, "2027-01-01T12:10:00Z", now), "Yesterday, 8:10pm");
  assert.match(saidPaidAt(zone, "2026-12-30T02:00:00Z", now), /^Wed 30 Dec.*, 10:00am$/);
});

test("PAY-98 refunding a PayNow payment tells the admin to send the money themselves, and never to wait for Stripe", () => {
  assert.match(refundIntro(true), /send the full amount back yourself/);
  const toast = refundReplyToast("package", {
    complete: true,
    requested_count: 1,
    covered_payment_count: 1,
    by_hand: true,
  });
  assert.equal(toast.tone, "success");
  assert.doesNotMatch(toast.message + refundIntro(true), /Stripe/);
  assert.match(refundIntro(false), /Stripe confirms/);
});

test("ATN-219 the PayNow settings say what customers can pay with, with and without card payments", () => {
  assert.match(checkoutSummary({ enabled: true, card_payments: true }), /card and PayNow/);
  assert.match(checkoutSummary({ enabled: true, card_payments: false }), /PayNow only/);
  assert.match(checkoutSummary({ enabled: false, card_payments: true }), /card only/);
  assert.match(checkoutSummary({ enabled: false, card_payments: false }), /can't pay online/);
});

test("PAY-98 the settings page previews the message, and reads the payment a bell link names", () => {
  assert.equal(messagePreview("Paid {price} for {package}, {name}"), "Paid S$180.00 for 10-class pack, Mei Tan");
  assert.equal(paymentParam("?payment=abc"), "abc");
  assert.equal(paymentParam(""), null);
});

test("PAY-135 a decided payment says when, to the minute, and by whom", () => {
  assert.equal(decidedLine("Asia/Singapore", { decided_at: "2026-12-26T07:05:00.000Z", decided_by_name: "Jo" }), "26 Dec 2026, 3:05pm, Jo");
  assert.equal(decidedLine("Asia/Singapore", { decided_at: null, decided_by_name: null }), "");
});
