import test from "node:test";
import assert from "node:assert/strict";
import { balanceChange, balanceModes, typedBalance } from "./package-balance";

test("PKG-106 an emptied New balance box is no balance, and 0 typed on purpose is one", () => {
  assert.equal(typedBalance(""), null);
  assert.equal(typedBalance("  "), null);
  assert.equal(typedBalance("0"), 0);
  assert.equal(typedBalance("12"), 12);
});

test("PKG-106 a New balance that is not a whole number is no balance", () => {
  for (const typed of ["1.5", "-1", "abc", "Infinity"]) assert.equal(typedBalance(typed), null, typed);
});

test("CUS-64 credits are added, taken away or set to a number, and sessions only added or taken away", () => {
  assert.deepEqual(balanceModes("credit_bundle"), ["add", "set"]);
  assert.deepEqual(balanceModes("trial"), ["add", "set"]);
  assert.deepEqual(balanceModes("pt"), ["add"]);
  assert.deepEqual(balanceChange("add", "2", 6), { delta: 2, after: 8 });
  assert.deepEqual(balanceChange("add", "-6", 6), { delta: -6, after: 0 });
  assert.deepEqual(balanceChange("set", "0", 6), { balance: 0, after: 0 });
});

test("CUS-64 what changes nothing, or would leave fewer than none, is not a change", () => {
  for (const typed of ["", " ", "0", "-7", "1.5", "abc"]) assert.equal(balanceChange("add", typed, 6), null, `add ${typed}`);
  for (const typed of ["", "6", "-1", "1.5"]) assert.equal(balanceChange("set", typed, 6), null, `set ${typed}`);
});
