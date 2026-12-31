import test from "node:test";
import assert from "node:assert/strict";
import { refundRefusal } from "./refund-refusals";
import { ERROR_CODES } from "./error-codes";

test("PAY-34 a Refund at a studio that takes no online payments says so, not an HTTP status", () => {
  const message = refundRefusal({ error: ERROR_CODES.payments_not_configured }, "Refund failed (HTTP 409).");
  assert.match(message, /isn't taking online payments/);
});

test("PAY-33 a Refund on a platform-account payment points the admin at the Stripe dashboard", () => {
  const message = refundRefusal({ error: ERROR_CODES.payment_on_platform_account }, "Refund failed (HTTP 409).");
  assert.match(message, /Stripe dashboard/);
});

test("PAY-118 a Refund on a payment taken on a Stripe account since replaced points the admin at the old account's dashboard", () => {
  assert.equal(
    refundRefusal({ error: "payment_on_replaced_account" }, "Refund failed (HTTP 409)."),
    "This payment was taken on a Stripe account the studio has since replaced, so it can't be refunded here. Refund it from the old account's Stripe dashboard.",
  );
});

test("PAY-33 a refusal it does not know keeps the caller's words", () => {
  assert.equal(refundRefusal({ error: "already_refunded" }, "fallback"), "fallback");
  assert.equal(refundRefusal(null, "fallback"), "fallback");
  assert.equal(refundRefusal("not a body", "fallback"), "fallback");
});
