import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, type Api } from "./api";
import {
  boughtText,
  changeFailure,
  changePackage,
  fetchPackageOptions,
  leftText,
  optionDetail,
  packageFacts,
  previewPackageChange,
  settledOnCustomerPage,
  type ChangePackage,
} from "./package-change";

const SINGAPORE = "Asia/Singapore";
const NOW = new Date("2027-01-01T04:00:00Z");

const pkg = (over: Partial<ChangePackage> = {}): ChangePackage => ({
  client_package_id: "p1",
  name: "10 Group Classes",
  kind: "credit_bundle",
  remaining: 1,
  total: 10,
  // 9 June at the studio, still the 8th in UTC.
  expires_at: "2027-06-08T17:00:00.000Z",
  not_started: false,
  purchased_at: "2026-08-11T17:00:00.000Z",
  amount_paid_sgd: "400.00",
  ...over,
});
const plan = (over: Partial<ChangePackage> = {}) =>
  pkg({ client_package_id: "u1", name: "Unlimited 3", kind: "unlimited", remaining: null, total: null, ...over });

test("PKG-112 the panel lists what is left of what was sold, when it ends, when it was bought and the price paid, on the studio's clock", () => {
  assert.deepEqual(packageFacts(SINGAPORE, pkg(), NOW), [
    ["Remaining", "1 of 10"],
    ["Expires", "9 Jun 2027"],
    ["Bought", "12 Aug 2026"],
    ["Price paid", "S$400.00"],
  ]);
  const first = (p: ChangePackage) => packageFacts(SINGAPORE, p, NOW).slice(0, 2).map(([name, value]) => `${name} ${value}`);
  assert.deepEqual(first(plan({ expires_at: null })), ["Remaining Unlimited", "Expires Not started"]);
  assert.deepEqual(first(pkg({ expires_at: "2026-12-02T04:00:00.000Z", remaining: 0 })), ["Remaining 0 of 10", "Expired 2 Dec 2026"]);
  assert.deepEqual(first(pkg({ remaining: 12 }))[0], "Remaining 12", "topped up past what was sold");
  assert.deepEqual(first(pkg({ total: null }))[0], "Remaining 1", "an imported one names no total");
});

test("PKG-111 a package that can pay says when it ends, and when it was bought only beside another of its name", () => {
  const other = pkg({ client_package_id: "p2", name: "20 Group Classes", expires_at: null });
  assert.equal(optionDetail(SINGAPORE, pkg(), [pkg(), other], NOW), "Expires 9 Jun 2027");
  assert.equal(optionDetail(SINGAPORE, other, [pkg(), other], NOW), "Not started");
  assert.equal(optionDetail(SINGAPORE, pkg({ expires_at: "2026-12-31T04:00:00Z" }), [other], NOW), "Expired 31 Dec 2026");
  const twin = pkg({ client_package_id: "p3" });
  assert.equal(optionDetail(SINGAPORE, pkg(), [twin], NOW), "Expires 9 Jun 2027. Bought 12 Aug 2026");
  assert.equal(boughtText(SINGAPORE, pkg()), "Bought 12 Aug 2026");
  assert.deepEqual([leftText(pkg(), 20), leftText(pkg(), 0), leftText(plan(), null)], ["20 left", "0 left", "Unlimited"]);
});

test("PKG-130 a refusal says what happened in words, and whether to start again, choose again or try again", () => {
  const refused = (status: number, body: unknown) => changeFailure(new ApiError(status, body));
  assert.deepEqual(refused(409, { error: "booking_package_changed", message: "Close it and open it again." }), {
    kind: "changed",
    message: "Someone else has changed the package for this class since you opened this.",
  });
  // The server's own sentence, whatever the reason.
  for (const message of ["20 Group Classes can’t pay for this class: No credits left.", "This booking was cancelled, so the package that paid for it can’t be changed."]) {
    assert.deepEqual(refused(409, { error: "package_change_not_allowed", reason: "any", message }), { kind: "refused", message });
  }
  assert.match(refused(404, { error: "client_package_not_found" }).message, /no longer on this client’s account/);
  assert.match(refused(404, { error: "booking_not_found" }).message, /no longer there/);
  assert.deepEqual(refused(409, { error: "package_refund_in_progress", message: "That package is being refunded, so it can't be used." }).kind, "refused");
  for (const gone of [new TypeError("Failed to fetch"), new ApiError(500, null), new ApiError(503, { error: "maintenance" })]) {
    assert.deepEqual(changeFailure(gone).kind, "failed");
    assert.match(changeFailure(gone).message, /try again/);
  }
  assert.match(refused(400, null).message, /HTTP 400/, "never nothing");
});

test("PKG-130 only what can't be put right here points to the customer page", () => {
  const points = (reason: string) => settledOnCustomerPage({ reason });
  assert.deepEqual(["class_too_old", "no_package", "charge_unknown"].map(points), [true, true, true]);
  assert.deepEqual(["booking_cancelled", "class_cancelled", "classpass", "package_voided"].map(points), [false, false, false, false]);
});

test("PKG-130 each call names the package shown as paying now, and the reason goes with the change alone", async () => {
  const sent: unknown[] = [];
  const api = {
    get: async (path: string) => void sent.push(["GET", path]),
    post: async (path: string, body: unknown) => void sent.push(["POST", path, body]),
  } as unknown as Api;
  await fetchPackageOptions(api, "bk");
  await previewPackageChange(api, "bk", { current: "a", chosen: "b" });
  await changePackage(api, "bk", { current: "a", chosen: "b" }, "Wrong package");
  assert.deepEqual(sent, [
    ["GET", "/portal/admin/bookings/bk/package-options"],
    ["GET", "/portal/admin/bookings/bk/package-change?current_client_package_id=a&client_package_id=b"],
    ["POST", "/portal/admin/bookings/bk/package-change", { current_client_package_id: "a", client_package_id: "b", reason: "Wrong package" }],
  ]);
});
