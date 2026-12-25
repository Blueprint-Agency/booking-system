import test from "node:test";
import assert from "node:assert/strict";
import { blockedByPayments, nextPaymentStep, NO_ONLINE_PAYMENTS, offeredWays, payingBy } from "./online-payments-rule.ts";
import { whatsappHref } from "./whatsapp.ts";
import { checkoutErrorMessage } from "./checkout-messages.ts";
import { ERROR_CODES } from "./error-codes.ts";

test("PAY-36 a studio that takes no online payments blocks a paid purchase", () => {
  assert.equal(blockedByPayments(false, "120.00"), true);
  assert.equal(blockedByPayments(false, 45), true);
});

test("PAY-36 a $0 purchase is never blocked — it never reaches the payment provider", () => {
  assert.equal(blockedByPayments(false, "0.00"), false);
  assert.equal(blockedByPayments(false, 0), false);
});

test("PAY-36 a studio that takes payments, or one not yet known, is never blocked", () => {
  assert.equal(blockedByPayments(true, "120.00"), false);
  assert.equal(blockedByPayments(null, "120.00"), false);
});

test("PAY-36 a price that is not a number reads as paid, never as free", () => {
  assert.equal(blockedByPayments(false, "not a price"), true);
});

test("PAY-97 a purchase is paid by what the member picked, held to what the studio takes", () => {
  const both = { card: true, paynow: true };
  assert.equal(payingBy(both, "card"), "card");
  assert.equal(payingBy(both, "paynow"), "paynow");
  assert.equal(payingBy(both, "paynow", true), "card", "a part payment is by card only");
  assert.equal(payingBy({ card: false, paynow: true }, "card"), "paynow", "the only way there is");
  assert.equal(payingBy({ card: true, paynow: false }, "paynow"), "card");
  assert.equal(payingBy(null, "paynow"), "card", "not known yet");
});

test("PAY-109 the member is shown every way the studio takes, a card on its own included", () => {
  assert.deepEqual(offeredWays({ card: true, paynow: true }), ["card", "paynow"]);
  assert.deepEqual(offeredWays({ card: true, paynow: false }), ["card"]);
  assert.deepEqual(offeredWays({ card: false, paynow: true }), ["paynow"]);
  assert.deepEqual(offeredWays({ card: false, paynow: false }), []);
  assert.deepEqual(offeredWays(null), [], "not known yet");
});

test("PAY-97 a started checkout goes to the PayNow page or to Stripe, as the server says", () => {
  assert.deepEqual(nextPaymentStep({ outcome: "paynow", paynow_payment_id: "p1" }), {
    way: "paynow",
    href: "/checkout/paynow/p1",
  });
  assert.deepEqual(nextPaymentStep({ url: "https://pay.test/cs_1" }), { way: "card", href: "https://pay.test/cs_1" });
  assert.equal(nextPaymentStep({ url: null }), null);
  assert.equal(nextPaymentStep(null), null);
});

test("PAY-97 the WhatsApp link carries the studio's number and message, and there is none without a number", () => {
  const href = whatsappHref("6580000001", "Paid S$180.00 for 10-class pack & mat");
  const url = new URL(href!);
  assert.equal(url.searchParams.get("phone"), "6580000001");
  assert.equal(url.searchParams.get("text"), "Paid S$180.00 for 10-class pack & mat");
  assert.equal(whatsappHref("", "hello"), null);
  assert.equal(whatsappHref(null, "hello"), null);
});

test("PAY-36 the server's refusal reads as the same plain sentence", () => {
  const message = checkoutErrorMessage({ error: ERROR_CODES.payments_not_configured }, "fallback", "Asia/Singapore");
  assert.equal(message, NO_ONLINE_PAYMENTS);
});
