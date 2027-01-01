import { test } from "node:test";
import assert from "node:assert/strict";
import { rosterPackageCells, telHref, type RosterPackage } from "./roster-package";

const ZONE = "Asia/Singapore";

const pkg = (over: Partial<RosterPackage> = {}): RosterPackage => ({
  name: "Ten class pass",
  kind: "credit_bundle",
  remaining: 5,
  // 00:30 on 15 January at the studio, still the 14th in UTC.
  expires_at: "2027-01-14T16:30:00.000Z",
  standing: "running",
  voided: false,
  ends_soon: false,
  running_low: false,
  ...over,
});
const cells = (over: Partial<RosterPackage> = {}) => rosterPackageCells(ZONE, "direct", pkg(over));

test("CHK-42 a running package reads its name, what is left and its last day on the studio's clock", () => {
  assert.deepEqual(cells(), {
    name: "Ten class pass",
    remaining: { text: "5 credits left", warn: false },
    expiry: { text: "Valid until 15 Jan 2027", warn: false },
  });
});

test("CHK-45 what needs renewing is worded, not only coloured", () => {
  assert.deepEqual(cells({ ends_soon: true }).expiry, { text: "Ends soon, 15 Jan 2027", warn: true });
  assert.deepEqual(cells({ standing: "expired" }).expiry, { text: "Expired 15 Jan 2027", warn: true });
  assert.deepEqual(cells({ remaining: 1, running_low: true }).remaining, { text: "1 credit left", warn: true });
  assert.deepEqual(cells({ remaining: 0, standing: "used_up", running_low: true }).remaining, {
    text: "No credits left",
    warn: true,
  });
});

test("CHK-42 an Unlimited Plan never shows a number of classes", () => {
  assert.deepEqual(cells({ kind: "unlimited", remaining: null }).remaining, { text: "Unlimited classes", warn: false });
});

test("CHK-42 a PT package counts sessions", () => {
  assert.equal(cells({ kind: "pt", remaining: 1 }).remaining?.text, "1 session left");
  assert.equal(cells({ kind: "pt", remaining: 4 }).remaining?.text, "4 sessions left");
});

test("CHK-42 a package that has not started has no date", () => {
  assert.deepEqual(cells({ standing: "dormant", expires_at: null }).expiry, { text: "Not started", warn: false });
});

test("CHK-42 a refunded package says so and nothing about what is left", () => {
  const c = cells({ standing: "ended", voided: true });
  assert.equal(c.remaining, null);
  assert.deepEqual(c.expiry, { text: "Refunded", warn: false });
  assert.equal(cells({ standing: "ended" }).expiry?.text, "Ended");
});

test("CHK-42 with no package, ClassPass is told from a visit with none recorded", () => {
  assert.deepEqual(rosterPackageCells(ZONE, "classpass", null), {
    name: "Paid by ClassPass",
    remaining: null,
    expiry: null,
  });
  assert.equal(rosterPackageCells(ZONE, "direct", null).name, "No package recorded");
  assert.equal(rosterPackageCells(ZONE, "direct", null, "Ana Host").name, "On Ana Host’s package");
});

test("CHK-43 a phone link dials digits and the plus alone", () => {
  assert.equal(telHref("+65 (8000) 0000"), "tel:+6580000000");
});
