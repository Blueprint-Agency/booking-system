import assert from "node:assert/strict";
import { test } from "node:test";
import { addOnPayload, isNewSale, type AddOnForm } from "./cross-location";

const form = (over: Partial<AddOnForm> = {}): AddOnForm => ({
  currentPaidSgd: null,
  amount: "60",
  method: null,
  processedBy: "customer",
  reason: "Paid at the counter",
  ...over,
});

test("FIN-105 an Add-On with a price cannot be saved until staff say how it was paid", () => {
  assert.equal(isNewSale(form()), true);
  assert.equal(addOnPayload(form()), null);
  assert.deepEqual(addOnPayload(form({ method: "cash" })), {
    paid_sgd: 60,
    method: "cash",
    processed_by: "customer",
    reason: "Paid at the counter",
  });
  assert.equal(addOnPayload(form({ method: "cash", processedBy: "" })), null, "FIN-117 nor until they say who conducted it");
  // One given free before is a sale once there is a price on it.
  assert.equal(addOnPayload(form({ currentPaidSgd: "0.00" })), null);
});

test("FIN-105 a free Add-On and a correction to one already paid for ask for no method", () => {
  assert.deepEqual(addOnPayload(form({ amount: "0" })), { paid_sgd: 0, reason: "Paid at the counter" });
  assert.deepEqual(addOnPayload(form({ currentPaidSgd: "40.00", amount: "45", method: "card" })), {
    paid_sgd: 45,
    reason: "Paid at the counter",
  });
});

test("a blank amount, a negative one or no reason cannot be saved", () => {
  for (const bad of [{ amount: " " }, { amount: "-1" }, { amount: "x" }, { reason: "  " }]) {
    assert.equal(addOnPayload(form({ method: "card", ...bad })), null, JSON.stringify(bad));
  }
});
