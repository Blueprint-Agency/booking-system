import test from "node:test";
import assert from "node:assert/strict";
import {
  addPackagePayload,
  addPackageSummary,
  priceCents,
  type AddPackageForm,
  type PackageChoice,
} from "./add-package";

const bundle: PackageChoice = {
  value: "class:b1",
  kind: "class",
  id: "b1",
  name: "Bundle of 10",
  priceSgd: "180.00",
  unlimited: false,
  durationMonths: null,
  instructorBound: false,
};
const plan: PackageChoice = { ...bundle, id: "u1", priceSgd: "300.00", unlimited: true, durationMonths: 3 };

const form = (over: Partial<AddPackageForm> = {}): AddPackageForm => ({
  requestId: "r1",
  chosen: bundle,
  price: "180.00",
  method: "card",
  note: "",
  locationId: "",
  crossLocation: false,
  crossLocationRateSgd: "20.00",
  instructorId: "",
  ...over,
});

test("PKG-100 the catalogue price paid by card or PayNow needs no note", () => {
  assert.deepEqual(addPackagePayload(form({ method: "paynow" })), {
    request_id: "r1",
    package_kind: "class",
    package_id: "b1",
    price_sgd: "180.00",
    total_sgd: "180.00",
    payment_method: "paynow",
    note: null,
    location_id: null,
    cross_location: false,
    instructor_id: null,
  });
  assert.equal(addPackagePayload(form({ method: null })), null, "how it was paid is never assumed");
});

test("PKG-100 a changed price, lower or higher, waits for a note", () => {
  for (const price of ["150", "200.50"]) {
    assert.equal(addPackageSummary(form({ price })).noteRequired, true);
    assert.equal(addPackagePayload(form({ price, note: "  " })), null);
    assert.equal(addPackagePayload(form({ price, note: "Agreed" }))?.price_sgd, Number(price).toFixed(2));
  }
  assert.equal(addPackageSummary(form({ price: "180" })).noteRequired, false, "180 is 180.00");
});

test("PKG-100 a gift is S$0, and S$0 is a gift whichever method was picked", () => {
  const gift = addPackagePayload(form({ method: "gift", note: "Prize" }));
  assert.deepEqual([gift?.price_sgd, gift?.payment_method], ["0.00", "gift"]);
  for (const method of ["card", null] as const) {
    const free = addPackagePayload(form({ method, price: "0", note: "Prize" }));
    assert.deepEqual([free?.price_sgd, free?.payment_method], ["0.00", "gift"]);
  }
  assert.equal(addPackagePayload(form({ method: "gift" })), null, "a gift says why");
});

test("PKG-100 the Add-On is charged on top for the plan's months, and is free with a gift", () => {
  const withAddOn = form({ chosen: plan, price: "300.00", locationId: "l1", crossLocation: true });
  assert.deepEqual(
    [addPackageSummary(withAddOn).addOnSgd, addPackageSummary(withAddOn).totalSgd],
    ["60.00", "360.00"],
  );
  const sent = addPackagePayload(withAddOn);
  assert.deepEqual([sent?.price_sgd, sent?.total_sgd], ["300.00", "360.00"], "the total shown is sent to be checked");
  assert.equal(addPackageSummary({ ...withAddOn, method: "gift" }).totalSgd, "0.00");
  // Still something to pay, so not a gift.
  assert.equal(addPackagePayload({ ...withAddOn, price: "0", note: "Free plan" })?.payment_method, "card");
  assert.equal(addPackagePayload({ ...withAddOn, locationId: "" }), null, "a plan names its home studio");
});

test("PKG-100 a price is dollars, to at most the cent", () => {
  assert.equal(priceCents(" 12.5 "), 1250);
  for (const bad of ["", "-1", "1.234", "abc", "1e3"]) assert.equal(priceCents(bad), null, bad);
  assert.equal(addPackagePayload(form({ price: "1.234", note: "x" })), null);
});
