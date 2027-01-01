import { test } from "node:test";
import assert from "node:assert/strict";
import {
  expirationDate,
  leftAndExpiry,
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
/** Payment type, Expiration date and Remaining, as the three columns read. */
const columns = (over: Partial<RosterPackage> = {}) => {
  const p = pkg(over);
  return [paymentType("direct", p), expirationDate(ZONE, p).text, remainingText(p)];
};
/** The narrow table's one line, whole. */
const line = (over: Partial<RosterPackage> = {}) => {
  const l = leftAndExpiry(ZONE, pkg(over))!;
  return [l.left, l.expiry.text].filter(Boolean).join(", ");
};

test("CHK-42 a running package reads its name, its last day on the studio's clock and what is left", () => {
  assert.deepEqual(columns(), ["Ten class pass", "15 Jan 2027", "5"]);
  assert.equal(line(), "5 left, expires 15 Jan 2027");
});

test("CHK-42 an Unlimited Plan never shows a number of classes", () => {
  const plan = { kind: "unlimited", remaining: null, name: "Unlimited 12" } as const;
  assert.deepEqual(columns(plan), ["Unlimited 12", "15 Jan 2027", "Unlimited"]);
  assert.equal(line(plan), "Unlimited, expires 15 Jan 2027");
});

test("CHK-42 nothing left is a 0, and a package that has not started has no date", () => {
  assert.equal(columns({ remaining: 0, standing: "used_up", running_low: true })[2], "0");
  assert.deepEqual(columns({ standing: "dormant", expires_at: null }), ["Ten class pass", "Not started", "5"]);
  assert.equal(line({ standing: "dormant", expires_at: null }), "5 left, not started");
});

test("CHK-42 a refunded package says so and nothing about what is left", () => {
  assert.deepEqual(columns({ standing: "ended", voided: true }), ["Ten class pass", "Refunded", "–"]);
  assert.equal(line({ standing: "ended", voided: true }), "Refunded");
  assert.deepEqual(columns({ standing: "ended" }), ["Ten class pass", "Ended", "–"]);
});

test("CHK-45 the date is marked when the backend says it ends soon or has passed, and never for a low balance", () => {
  const marked = (over: Partial<RosterPackage>) => {
    const p = pkg(over);
    assert.equal(leftAndExpiry(ZONE, p)!.expiry.warn, expirationDate(ZONE, p).warn, "the same on a narrow table");
    return expirationDate(ZONE, p).warn;
  };
  assert.equal(marked({}), false);
  assert.equal(marked({ ends_soon: true }), true);
  assert.equal(marked({ standing: "expired" }), true);
  assert.equal(marked({ remaining: 1, running_low: true }), false);
  assert.equal(marked({ standing: "ended", voided: true }), false);
  assert.equal(line({ standing: "expired" }), "5 left, expired 15 Jan 2027", "and said in words where there is room");
});

test("CHK-42 with no package, ClassPass is told from a visit with none recorded", () => {
  assert.equal(paymentType("classpass", null), "ClassPass");
  assert.equal(paymentType("direct", null), "No package recorded");
  assert.equal(paymentType("direct", null, "Ana Host"), "On Ana Host’s package");
  assert.deepEqual(expirationDate(ZONE, null), { text: "–", warn: false });
  assert.equal(remainingText(null), "–");
  assert.equal(leftAndExpiry(ZONE, null), null);
});

test("CHK-43 a phone link dials digits and the plus alone", () => {
  assert.equal(telHref("+65 (8000) 0000"), "tel:+6580000000");
});
