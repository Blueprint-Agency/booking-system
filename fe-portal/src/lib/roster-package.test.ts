import { test } from "node:test";
import assert from "node:assert/strict";
import { rosterPackageText, telHref, type RosterPackage } from "./roster-package";

const ZONE = "Asia/Singapore";
const NOW = new Date("2027-01-10T04:00:00.000Z");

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
const text = (over: Partial<RosterPackage> = {}, now = NOW) => rosterPackageText(ZONE, "direct", pkg(over), { now });

test("CHK-42 a running package reads its name, what is left and its last day on the studio's clock", () => {
  assert.deepEqual(text(), {
    name: "Ten class pass",
    detail: { text: "5 credits left · until 15 Jan 2027", warn: false },
    short: { text: "5 credits left", warn: false },
  });
});

test("CHK-45 what needs renewing is worded, not only coloured", () => {
  assert.deepEqual(text({ ends_soon: true }).detail, { text: "5 credits left · ends soon, 15 Jan 2027", warn: true });
  assert.deepEqual(text({ standing: "expired" }).detail, { text: "Expired 15 Jan 2027", warn: true });
  assert.deepEqual(text({ remaining: 1, running_low: true }).detail, {
    text: "1 credit left · until 15 Jan 2027",
    warn: true,
  });
  assert.deepEqual(text({ remaining: 0, standing: "used_up", running_low: true }).detail, {
    text: "No credits left · until 15 Jan 2027",
    warn: true,
  });
});

test("CHK-45 a package on its last day ends today, by the studio's day and not UTC's", () => {
  // 15 January has begun at the studio; in UTC it is still the 14th.
  const lastDay = new Date("2027-01-14T16:05:00.000Z");
  assert.deepEqual(text({ ends_soon: true }, lastDay).detail, { text: "5 credits left · ends today", warn: true });
  // Five minutes earlier it was the 14th there, a day short of it.
  assert.equal(text({ ends_soon: true }, new Date("2027-01-14T15:55:00.000Z")).short.text, "Ends 15 Jan");
});

test("CHK-45 a phone's one line says the most pressing thing", () => {
  const short = (over: Partial<RosterPackage>) => text(over).short;
  assert.deepEqual(short({ standing: "expired", remaining: 1, running_low: false }), {
    text: "Expired 15 Jan 2027",
    warn: true,
  });
  assert.deepEqual(short({ remaining: 1, running_low: true, ends_soon: true }), { text: "1 credit left", warn: true });
  assert.deepEqual(short({ ends_soon: true }), { text: "Ends 15 Jan", warn: true });
  assert.deepEqual(short({ kind: "unlimited", remaining: null, name: "Unlimited 12" }), {
    text: "Unlimited 12",
    warn: false,
  });
});

test("CHK-42 an Unlimited Plan never shows a number of classes", () => {
  const plan = { kind: "unlimited", remaining: null } as const;
  assert.deepEqual(text(plan).detail, { text: "Unlimited · until 15 Jan 2027", warn: false });
  assert.deepEqual(text({ ...plan, ends_soon: true }).detail, { text: "Ends soon, 15 Jan 2027", warn: true });
});

test("CHK-42 a PT package counts sessions", () => {
  assert.equal(text({ kind: "pt", remaining: 1 }).short.text, "1 session left");
  assert.equal(text({ kind: "pt", remaining: 4 }).short.text, "4 sessions left");
});

test("CHK-42 a package that has not started has no date", () => {
  assert.deepEqual(text({ standing: "dormant", expires_at: null }).detail, {
    text: "5 credits left · not started",
    warn: false,
  });
});

test("CHK-42 a refunded package says so and nothing about what is left", () => {
  const refunded = text({ standing: "ended", voided: true });
  assert.deepEqual(refunded.detail, { text: "Refunded", warn: false });
  assert.deepEqual(refunded.short, { text: "Refunded", warn: false });
  assert.equal(text({ standing: "ended" }).detail?.text, "Ended");
});

test("CHK-42 with no package, ClassPass is told from a visit with none recorded", () => {
  assert.deepEqual(rosterPackageText(ZONE, "classpass", null), {
    name: "Paid by ClassPass",
    detail: null,
    short: { text: "Paid by ClassPass", warn: false },
  });
  assert.equal(rosterPackageText(ZONE, "direct", null).name, "No package recorded");
  assert.equal(rosterPackageText(ZONE, "direct", null, { coveredBy: "Ana Host" }).name, "On Ana Host’s package");
});

test("CHK-43 a phone link dials digits and the plus alone", () => {
  assert.equal(telHref("+65 (8000) 0000"), "tel:+6580000000");
});
