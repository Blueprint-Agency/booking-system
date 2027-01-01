import test from "node:test";
import assert from "node:assert/strict";
import { lastPaid, returnedSgd } from "./partial-payments";

test("RFD-99 a partial payment says how long ago the last payment was", () => {
  assert.equal(lastPaid(0), "Less than a day ago");
  assert.equal(lastPaid(1), "1 day ago");
  assert.equal(lastPaid(41), "41 days ago");
});

test("RFD-99 a partial payment says what already went back, and nothing when nothing did", () => {
  assert.equal(returnedSgd({ paid_sgd: "100.10", refund_amount_sgd: "75.05" }), "25.05");
  assert.equal(returnedSgd({ paid_sgd: "100.10", refund_amount_sgd: "100.10" }), null);
});
