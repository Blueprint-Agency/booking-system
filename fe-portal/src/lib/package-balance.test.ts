import test from "node:test";
import assert from "node:assert/strict";
import { typedBalance } from "./package-balance";

test("PKG-106 an emptied New balance box is no balance, and 0 typed on purpose is one", () => {
  assert.equal(typedBalance(""), null);
  assert.equal(typedBalance("  "), null);
  assert.equal(typedBalance("0"), 0);
  assert.equal(typedBalance("12"), 12);
});

test("PKG-106 a New balance that is not a whole number is no balance", () => {
  for (const typed of ["1.5", "-1", "abc", "Infinity"]) assert.equal(typedBalance(typed), null, typed);
});
