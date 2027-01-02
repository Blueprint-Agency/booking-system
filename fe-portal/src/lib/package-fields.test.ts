import { test } from "node:test";
import assert from "node:assert/strict";
import { packageFields, runningLow, type PackageFieldsInput } from "./package-fields";

const ZONE = "Asia/Singapore";

const fields = (over: Partial<PackageFieldsInput> = {}) =>
  packageFields(
    {
      kind: "credit_bundle",
      credits_or_sessions_remaining: 7,
      credits_or_sessions_total: 10,
      expires_at: "2027-01-05T15:59:59.000Z",
      dormant: false,
      used_count: 3,
      purchased_at: "2025-11-07T18:00:00.000Z",
      amount_paid_sgd: "1000.00",
      list_price_sgd: "1000.00",
      promo_code: null,
      paid_online: true,
      complimentary: false,
      unlimited_location: null,
      cross_location_paid_sgd: null,
      bound_instructor: null,
      ...over,
    },
    ZONE,
  );

test("CUS-56 a package reads as one value under each label, its dates on the studio's clock", () => {
  assert.deepEqual(fields(), {
    left: "7 of 10 credits",
    validUntil: "5 Jan 2027",
    until: "Until 5 Jan 2027",
    used: "3",
    // 2am on the 8th at the studio.
    bought: "8 Nov 2025",
    paid: { amount: "S$1,000.00", notes: [] },
    homeStudio: null,
    otherStudios: null,
    instructor: null,
  });
});

test("CUS-56 a package with no count says Unlimited, and a private one counts sessions", () => {
  assert.equal(
    fields({ kind: "unlimited", credits_or_sessions_remaining: null, credits_or_sessions_total: null }).left,
    "Unlimited",
  );
  assert.equal(fields({ kind: "pt" }).left, "7 of 10 sessions");
  assert.equal(fields({ credits_or_sessions_remaining: 1 }).left, "1 of 10 credits");
  assert.equal(fields({ credits_or_sessions_remaining: 0, credits_or_sessions_total: 1 }).left, "0 of 1 credit");
  assert.equal(fields({ credits_or_sessions_remaining: 0, credits_or_sessions_total: null }).left, "0 credits");
});

test("CUS-56 with no end date, a package waiting for a first booking says Not started and any other No expiry", () => {
  for (const said of ["validUntil", "until"] as const) {
    assert.equal(fields({ expires_at: null, dormant: true })[said], "Not started");
    assert.equal(fields({ expires_at: null })[said], "No expiry");
  }
});

test("CUS-56 a package they can still use is marked at its last credit, and never an unlimited or a past one", () => {
  const low = (left: number | null, standing = "running") => runningLow({ credits_or_sessions_remaining: left, standing });
  assert.deepEqual([low(2), low(1), low(0), low(1, "dormant")], [false, true, true, true]);
  assert.deepEqual([low(null), low(0, "used_up"), low(1, "expired")], [false, false, false]);
});

test("CUS-56 none used reads 0, and a server that does not send the count a dash", () => {
  assert.equal(fields({ used_count: 0 }).used, "0");
  assert.equal(fields({ used_count: undefined }).used, "–");
});

test("CUS-56 a plan says where it covers, and a private package whose sessions it holds", () => {
  const plan = { kind: "unlimited" as const, unlimited_location: { name: "North" } };
  const covers = (over: Partial<PackageFieldsInput>) => [fields(over).homeStudio, fields(over).otherStudios, fields(over).instructor];
  assert.deepEqual(covers(plan), ["North", "Not included", null]);
  assert.deepEqual(covers({ ...plan, cross_location_paid_sgd: "50.00" }), ["North", "Included, Add-On S$50.00", null]);
  assert.deepEqual(covers({ kind: "pt" }), [null, null, "Any instructor"]);
  assert.deepEqual(covers({ kind: "pt", bound_instructor: { name: "Coach One" } }), [null, null, "Coach One"]);
});

test("CUS-57 a package with no online payment and not a gift says Offline, with no discount derived", () => {
  assert.deepEqual(fields({ paid_online: false, amount_paid_sgd: "900.00", promo_code: "INVENTED" }).paid, {
    amount: "S$900.00",
    notes: ["Offline"],
  });
});

test("CUS-57 a discounted package says its list price, the money off and the promo code", () => {
  assert.deepEqual(fields({ amount_paid_sgd: "800.50", list_price_sgd: "1200.00", promo_code: "INVENTED" }).paid, {
    amount: "S$800.50",
    notes: ["List S$1,200.00", "S$399.50 off", "Code INVENTED"],
  });
});

test("CUS-57 a gift is not called offline, and a price above the list derives no discount", () => {
  assert.deepEqual(fields({ paid_online: false, complimentary: true, amount_paid_sgd: "0.00" }).paid, {
    amount: "S$0.00",
    notes: ["List S$1,000.00", "S$1,000.00 off"],
  });
  assert.deepEqual(fields({ amount_paid_sgd: "1100.00" }).paid.notes, ["List S$1,000.00"]);
});
