import { test } from "node:test";
import assert from "node:assert/strict";
import {
  expirationDate,
  packageLine,
  paymentType,
  remainingText,
  telHref,
  type RosterPackage,
} from "./roster-package";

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
/** 3 January 2027 at the studio. */
const NOW = new Date("2027-01-03T04:00:00.000Z");
/** Package, Expires and Left, as the three columns read. */
const columns = (over: Partial<RosterPackage> = {}, now = NOW) => {
  const p = pkg(over);
  return [paymentType("direct", p), expirationDate(ZONE, p, now).text, remainingText(p)];
};
/** The one line a phone has. */
const line = (over: Partial<RosterPackage> = {}) =>
  packageLine(ZONE, { source: "direct", package: pkg(over), covered_by: null }, NOW).text;

test("CHK-42 a running package reads its name, its last day on the studio's clock and what is left", () => {
  assert.deepEqual(columns(), ["Ten class pass", "15 Jan", "5"]);
  assert.equal(line(), "Ten class pass, 5 left");
  // The year only when it is not the studio's own.
  assert.equal(columns({}, new Date("2026-12-31T15:00:00.000Z"))[1], "15 Jan 2027");
  assert.equal(columns({}, new Date("2026-12-31T17:00:00.000Z"))[1], "15 Jan");
});

test("CHK-42 an Unlimited Plan never shows a number of classes", () => {
  const plan = { kind: "unlimited", remaining: null, name: "Unlimited 12" } as const;
  assert.deepEqual(columns(plan), ["Unlimited 12", "15 Jan", "Unlimited"]);
  assert.equal(line(plan), "Unlimited 12");
});

test("CHK-42 nothing left is a 0, and a package that has not started has no date", () => {
  assert.equal(columns({ remaining: 0, standing: "used_up", running_low: true })[2], "0");
  assert.deepEqual(columns({ standing: "dormant", expires_at: null }), ["Ten class pass", "Not started", "5"]);
  assert.equal(line({ standing: "dormant", expires_at: null }), "Ten class pass, 5 left");
});

test("CHK-42 a refunded package says so and nothing about what is left", () => {
  assert.deepEqual(columns({ standing: "ended", voided: true }), ["Ten class pass", "Refunded", "–"]);
  assert.equal(line({ standing: "ended", voided: true }), "Ten class pass, refunded");
  assert.deepEqual(columns({ standing: "ended" }), ["Ten class pass", "Ended", "–"]);
});

test("CHK-45 the date is marked when the backend says it ends soon or has passed, and never for a low balance", () => {
  const marked = (over: Partial<RosterPackage>) => {
    const p = pkg(over);
    const onPhone = packageLine(ZONE, { source: "direct", package: p, covered_by: null }, NOW);
    assert.equal(onPhone.warn, expirationDate(ZONE, p, NOW).warn, "the same on a phone");
    return onPhone.warn;
  };
  assert.equal(line({ ends_soon: true }), "Expires 15 Jan", "which is then all a phone says");
  assert.equal(marked({}), false);
  assert.equal(marked({ ends_soon: true }), true);
  assert.equal(marked({ standing: "expired" }), true);
  assert.equal(marked({ remaining: 1, running_low: true }), false);
  assert.equal(marked({ standing: "ended", voided: true }), false);
  assert.equal(line({ standing: "expired" }), "Expired 15 Jan");
});

test("CHK-42 with no package, ClassPass is told from a visit with none recorded", () => {
  assert.equal(paymentType("classpass", null), "ClassPass");
  assert.equal(paymentType("direct", null), "No package recorded");
  assert.equal(paymentType("direct", null, "Ana Host"), "On Ana Host’s package");
  assert.deepEqual(expirationDate(ZONE, null), { text: "–", warn: false });
  assert.equal(remainingText(null), "–");
  assert.deepEqual(packageLine(ZONE, { source: "classpass", package: null, covered_by: null }, NOW), { text: "ClassPass", warn: false });
});

test("CHK-43 a phone link dials digits and the plus alone", () => {
  assert.equal(telHref("+65 (8000) 0000"), "tel:+6580000000");
});
