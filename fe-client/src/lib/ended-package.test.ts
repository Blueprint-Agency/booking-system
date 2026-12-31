import test from "node:test";
import assert from "node:assert/strict";
import { endedBecause } from "./ended-package.ts";

const NOW = Date.parse("2026-10-10T00:00:00Z");
const past = "2026-10-01T00:00:00Z";
const ahead = "2026-11-01T00:00:00Z";

test("PKG-110 a refunded package reads as refunded, whatever its date or balance", () => {
  for (const expiresAt of [null, past, ahead]) {
    assert.equal(endedBecause({ refunded: true, expiresAt }, NOW), "refunded");
  }
});

test("PKG-110 any other ended package expired, or was used up", () => {
  assert.equal(endedBecause({ refunded: false, expiresAt: past }, NOW), "expired");
  assert.equal(endedBecause({ refunded: false, expiresAt: ahead }, NOW), "used_up");
  assert.equal(endedBecause({ refunded: false, expiresAt: null }, NOW), "used_up");
});
