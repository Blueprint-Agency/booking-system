import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import {
  alreadyRefunded,
  checkoutSummary,
  decisionTag,
  messagePreview,
  paymentParam,
  paynowFailureMessage,
  refundedHere,
  undoable,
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
