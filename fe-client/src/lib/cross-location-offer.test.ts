import test from "node:test";
import assert from "node:assert/strict";
import { offersCrossLocation } from "./cross-location-offer.ts";

const one = [{ id: "a" }];
const two = [{ id: "a" }, { id: "b" }];

test("PAY-125 checkout offers the Add-On only where the studio has another location and a rate", () => {
  assert.equal(offersCrossLocation(one, "a", "30.00"), false);
  assert.equal(offersCrossLocation(one, null, "30.00"), false, "before a home studio is picked too");
  assert.equal(offersCrossLocation(two, null, "30.00"), true);
  assert.equal(offersCrossLocation(two, "a", "30.00"), true);
  assert.equal(offersCrossLocation(two, "a", "0.00"), false, "no rate, nothing to sell");
  assert.equal(offersCrossLocation(null, null, "30.00"), false, "the locations have not loaded");
});
