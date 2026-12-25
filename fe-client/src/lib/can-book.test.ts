import assert from "node:assert/strict";
import { test } from "node:test";
import { holdsClassPackage } from "./can-book.ts";

const none = { has_active_unlimited: false, has_active_bundle_credits: false };
const empty = { isUnlimited: false, classCredits: 0 };

test("BKG-54 a member whose last credit just came back can book, though the schedule's cached answer still says no", () => {
  assert.equal(holdsClassPackage(none, { isUnlimited: false, classCredits: 1 }), true);
  assert.equal(holdsClassPackage(none, { isUnlimited: true, classCredits: 0 }), true);
  // The packages read is still to land: the cached answer stands.
  assert.equal(holdsClassPackage({ ...none, has_active_bundle_credits: true }, empty), true);
  assert.equal(holdsClassPackage({ ...none, has_active_unlimited: true }, empty), true);
});

test("BKG-54 a member neither read finds a package for needs one", () => {
  assert.equal(holdsClassPackage(none, empty), false);
  assert.equal(holdsClassPackage(null, empty), false);
});
