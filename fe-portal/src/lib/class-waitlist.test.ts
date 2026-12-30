import test from "node:test";
import assert from "node:assert";
import { ApiError, type Api } from "./api";
import {
  addToClassCost,
  addToClassRefusal,
  fetchWaitlistSwitch,
  paymentStatusLine,
  setWaitlistsOn,
  staffBookingPrompt,
  staffJoinRefusal,
  waitingTag,
  waitlistCanPay,
  waitlistFieldLabel,
  waitlistRowStatus,
  waitlistStat,
} from "./class-waitlist";

// The studio's zone, which the clash sentences read their times in.
const SG = "Asia/Singapore";

test("CPS-149 a ClassPass member waiting on a class reads as booked through ClassPass, not as a package that can't pay", () => {
  assert.strictEqual(paymentStatusLine({ status: "classpass" }), "Booked through ClassPass");
  assert.strictEqual(waitlistCanPay({ status: "classpass" }), true);
  assert.strictEqual(waitlistCanPay({ status: "pending", package_name: "10-Class Pack" }), true);
  assert.strictEqual(waitlistCanPay({ status: "cannot_pay", reason: "insufficient_credits" }), false);
});

test("WTL-17 a waiting member who could pay names the package that would", () => {
  assert.strictEqual(
    paymentStatusLine({ status: "pending", package_name: "10-Class Pack" }),
    "Pending: 10-Class Pack",
  );
});

test("WTL-17 a waiting member who can't pay says why, in staff terms", () => {
  assert.strictEqual(
    paymentStatusLine({ status: "cannot_pay", reason: "insufficient_credits" }),
    "Can't pay: no package with enough credits",
  );
  assert.strictEqual(
    paymentStatusLine({ status: "cannot_pay", reason: "location_not_covered" }),
    "Can't pay: their plan doesn't cover this studio",
  );
  assert.strictEqual(
    paymentStatusLine({ status: "cannot_pay", reason: "plan_expires_before_class" }),
    "Can't pay: their plan ends before the class",
  );
});

test("RFD-52 a waiting member whose package is being refunded says so in the panel", () => {
  assert.strictEqual(
    paymentStatusLine({ status: "cannot_pay", reason: "package_refund_in_progress" }),
    "Can't pay: their package is being refunded",
  );
});

test("RFD-65 a waiting member whose package's payment is disputed says so in the panel", () => {
  assert.strictEqual(
    paymentStatusLine({ status: "cannot_pay", reason: "package_payment_disputed" }),
    "Can't pay: the payment for their package is disputed",
  );
});

test("WTL-51 a row says what Add to class spends and from which package, and nothing when no package pays", () => {
  const pending = { status: "pending", package_name: "10-Class Pack" } as const;
  assert.strictEqual(
    addToClassCost({ payment_status: pending, credits_to_spend: 1 }),
    "Adding them spends 1 credit from 10-Class Pack.",
  );
  assert.strictEqual(
    addToClassCost({ payment_status: pending, credits_to_spend: 2 }),
    "Adding them spends 2 credits from 10-Class Pack.",
  );
  assert.strictEqual(
    addToClassCost({ payment_status: { status: "pending", package_name: "Unlimited" }, credits_to_spend: 0 }),
    "Adding them spends no credit: Unlimited covers it.",
  );
  assert.strictEqual(
    addToClassCost({ payment_status: { status: "cannot_pay", reason: "insufficient_credits" }, credits_to_spend: null }),
    null,
  );
  assert.strictEqual(addToClassCost({ payment_status: { status: "classpass" }, credits_to_spend: 0 }), null);
});

test("the Waitlist stat reads waiting over the line's length", () => {
  assert.strictEqual(waitlistStat({ waiting: 3, capacity_waitlist: 5 }), "3 / 5");
});

test("WTL-24 a timetable cell says how many are waiting, and nothing when nobody is", () => {
  assert.strictEqual(waitingTag(2), "+2 waiting");
  assert.strictEqual(waitingTag(0), null);
  assert.strictEqual(waitingTag(null), null);
  assert.strictEqual(waitingTag(undefined), null);
});

test("WTL-22 a full class with an open line asks an admin to overbook or add to the waitlist", () => {
  const prompt = staffBookingPrompt(
    new ApiError(409, { error: "class_full", waitlist_open: true, waiting: 1, capacity_waitlist: 5 }),
    "admin",
    SG,
  );
  assert.deepStrictEqual(prompt, {
    kind: "full",
    message: "No seats left. Overbook, or add to the waitlist?",
    canOverbook: true,
    canWaitlist: true,
  });
});

test("WTL-22 an instructor is offered the waitlist and no overbook", () => {
  const prompt = staffBookingPrompt(new ApiError(409, { error: "class_full", waitlist_open: true }), "instructor", SG);
  assert.deepStrictEqual(prompt, {
    kind: "full",
    message: "No seats left. Add to the waitlist?",
    canOverbook: false,
    canWaitlist: true,
  });
});

test("a full class whose line is closed offers no waitlist", () => {
  assert.deepStrictEqual(
    staffBookingPrompt(new ApiError(409, { error: "class_full", waitlist_open: false }), "admin", SG),
    { kind: "full", message: "No seats left. Overbook?", canOverbook: true, canWaitlist: false },
  );
  assert.deepStrictEqual(
    staffBookingPrompt(new ApiError(409, { error: "class_full", waitlist_open: false }), "instructor", SG),
    { kind: "full", message: "No seats left.", canOverbook: false, canWaitlist: false },
  );
});

test("any other booking refusal is passed through as an error", () => {
  assert.deepStrictEqual(staffBookingPrompt(new ApiError(409, { error: "already_booked" }), "admin", SG), {
    kind: "error",
    message: "This member is already booked on this class.",
  });
});

test("WTL-22 a refused Add to waitlist says why", () => {
  assert.strictEqual(
    staffJoinRefusal(new ApiError(409, { error: "waitlist_full" }), SG),
    "The waitlist for this class is full.",
  );
  assert.strictEqual(
    staffJoinRefusal(new ApiError(409, { error: "waitlist_closed", window_hours: 24 }), SG),
    "This class starts within 24 hours, so the waitlist has closed.",
  );
  assert.strictEqual(
    staffJoinRefusal(new ApiError(409, { error: "already_waitlisted" }), SG),
    "This member is already on the waitlist.",
  );
  assert.strictEqual(
    staffJoinRefusal(new ApiError(409, { error: "insufficient_credits" }), SG),
    "This member has no package that can pay for this class.",
  );
  assert.strictEqual(staffJoinRefusal(new ApiError(500, null), SG), "Couldn't add the member to the waitlist (HTTP 500).");
});

test("WTL-18 Add to class for a member who can't pay shows the selection reason on the row", () => {
  assert.deepStrictEqual(addToClassRefusal(new ApiError(409, { error: "insufficient_credits" }), "admin", SG), {
    kind: "error",
    message: "This member has no package that can pay for this class.",
  });
});

test("WTL-62 Add to class says why it was refused: the server's sentence, or ours for a code it words nothing for, never a bare HTTP status", () => {
  const blocked = "This member has been blocked, so they can’t be added to the class. Unblock them first, or remove them from the waitlist.";
  const said = (body: Record<string, unknown>) => addToClassRefusal(new ApiError(409, body), "admin", SG).message;
  assert.strictEqual(said({ error: "client_blocked", message: blocked }), blocked);
  assert.strictEqual(said({ error: "client_blocked" }), "This member is blocked. Unblock them first.");
  // A code newer than this tab, worded by the server.
  assert.strictEqual(said({ error: "something_new", message: "Not on a Sunday." }), "Not on a Sunday.");
  // Every other code the server can answer Add to class with.
  for (const error of [
    "already_booked",
    "class_already_started",
    "class_not_found",
    "classpass_reservation_taken",
    "client_package_not_found",
    "insufficient_credits",
    "location_not_covered",
    "not_accepted",
    "not_your_session",
    "package_payment_disputed",
    "package_refund_in_progress",
    "plan_expires_before_class",
    "waitlist_entry_not_found",
  ]) {
    assert.doesNotMatch(said({ error }), /HTTP/, error);
  }
  // Putting a member in the line words an unknown refusal the same way.
  assert.strictEqual(staffJoinRefusal(new ApiError(409, { error: "something_new", message: "Not on a Sunday." }), SG), "Not on a Sunday.");
});

test("WTL-63 a blocked member's row says so in place of what adding them would spend", () => {
  const row = { payment_status: { status: "pending", package_name: "10-Class Pack" }, credits_to_spend: 1 } as const;
  assert.strictEqual(addToClassCost({ ...row, blocked: true }), null);
  assert.strictEqual(waitlistRowStatus({ ...row, blocked: true }), "Blocked: can't be added");
  assert.strictEqual(waitlistRowStatus({ ...row, blocked: false }), "Pending: 10-Class Pack");
  // A backend that does not send it yet.
  assert.strictEqual(waitlistRowStatus(row), "Pending: 10-Class Pack");
});

test("WTL-19 Add to class into a full room asks an admin to overbook, and tells an instructor no", () => {
  assert.deepStrictEqual(addToClassRefusal(new ApiError(409, { error: "class_full" }), "admin", SG), {
    kind: "full",
    message: "No seats left. Overbook?",
    canOverbook: true,
  });
  assert.deepStrictEqual(addToClassRefusal(new ApiError(409, { error: "class_full" }), "instructor", SG), {
    kind: "error",
    message: "No seats left.",
  });
});

test("a waitlist row that has already gone reads so", () => {
  assert.deepStrictEqual(addToClassRefusal(new ApiError(404, { error: "waitlist_entry_not_found" }), "admin", SG), {
    kind: "error",
    message: "This member is no longer on the waitlist.",
  });
});

test("WTL-23 the capacity form's Waitlist field says when the studio has waitlists off", () => {
  assert.strictEqual(waitlistFieldLabel(true), "Waitlist");
  assert.strictEqual(waitlistFieldLabel(false), "Waitlist (waitlists are off)");
  assert.strictEqual(waitlistFieldLabel(undefined), "Waitlist", "unknown yet reads as the plain label");
});

test("WTL-53 Global Policy reads the studio's waitlist switch, off until somebody sets it, and saves that switch alone", async () => {
  const flags = [{ key: "something_else", enabled: true, updated_at: "2026-10-01T00:00:00Z" }];
  const calls: unknown[] = [];
  const api = {
    get: async () => ({ feature_flags: flags }),
    patch: async (path: string, body?: unknown) => void calls.push([path, body]),
  } as unknown as Api;

  assert.deepStrictEqual(await fetchWaitlistSwitch(api), { enabled: false, updatedAt: null });
  flags.push({ key: "waitlist_enabled", enabled: true, updated_at: "2026-10-04T07:38:00Z" });
  assert.deepStrictEqual(await fetchWaitlistSwitch(api), { enabled: true, updatedAt: "2026-10-04T07:38:00Z" });

  await setWaitlistsOn(api, false);
  assert.deepStrictEqual(calls, [["/portal/admin/feature-flags/waitlist_enabled", { enabled: false }]]);
});
