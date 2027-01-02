import test from "node:test";
import assert from "node:assert";
import { ApiError } from "./api";
import { capacityLine } from "./capacity";
import {
  addedMemberLine,
  bookingsToCancel,
  classCancelOffer,
  memberSearchNotice,
  offersAddMember,
  packagePick,
  payingPackageOptions,
  seatsSummary,
  sourceBadge,
  staffBookingRefusal,
  staffRefusalCopy,
  type StaffMemberPackage,
} from "./class-seats";

// The dates these tests read are instants that fall on Singapore calendar days,
// and the page words them on the studio's clock, which is passed in: the
// runner's own zone is irrelevant.
const SINGAPORE = "Asia/Singapore";

const CLASS = {
  capacity_online: 10,
  capacity_buffer: 6,
  attendance_capacity: 16,
  online_used: 6,
  buffer_used: 2,
  overbook_used: 0,
  attending: 8,
};

test("the session stats read people over attendance capacity, and the seats by kind", () => {
  assert.deepStrictEqual(seatsSummary(CLASS), {
    booked: "8 / 16",
    seats: "6 / 10 online · 2 / 6 buffer",
    overbooked: null,
  });
});

test("an overbooked class says how many", () => {
  assert.strictEqual(seatsSummary({ ...CLASS, overbook_used: 2, attending: 10 }).overbooked, "2 overbooked");
});

test("SEAT-07 cancelling a class counts everyone booked but the no-shows, whose bookings it leaves", () => {
  const totals = { booked: 1, attended: 1, no_show: 1, late_cancel: 3 };
  assert.strictEqual(bookingsToCancel(totals), 2);
  assert.strictEqual(bookingsToCancel({ booked: 0, attended: 0 }), 0);
});

test("CPS-05 a ClassPass booking carries a ClassPass badge; a direct booking carries none", () => {
  assert.strictEqual(sourceBadge("classpass"), "ClassPass");
  assert.strictEqual(sourceBadge("direct"), null);
});

test("SEAT-01 Add member's confirmation names the seat the booking took", () => {
  assert.strictEqual(addedMemberLine("Ana Lim", "online"), "Ana Lim was added to an online seat.");
  assert.strictEqual(addedMemberLine("Ana Lim", "buffer"), "Ana Lim was added to a buffer seat.");
  assert.strictEqual(addedMemberLine("Ana Lim", "overbook"), "Ana Lim was added as an overbooking.");
});

test("a full class asks an admin whether to overbook", () => {
  const refusal = staffBookingRefusal(new ApiError(409, { error: "class_full", waitlist_open: false }), "admin", SINGAPORE);
  assert.deepStrictEqual(refusal, { kind: "full", message: "No seats left. Overbook?", canOverbook: true });
});

test("a full class tells an instructor there are no seats, with nothing to override", () => {
  const refusal = staffBookingRefusal(new ApiError(409, { error: "class_full" }), "instructor", SINGAPORE);
  assert.deepStrictEqual(refusal, { kind: "full", message: "No seats left.", canOverbook: false });
});

test("BKG-61 Add member is offered on a class whether or not it has started, to staff who manage its roster, and never on a cancelled class or a private session", () => {
  const open = { kind: "class", cancelled: false, managesRosters: true } as const;
  assert.strictEqual(offersAddMember(open), true);
  assert.strictEqual(offersAddMember({ ...open, cancelled: true }), false);
  assert.strictEqual(offersAddMember({ ...open, managesRosters: false }), false);
  assert.strictEqual(offersAddMember({ ...open, kind: "pt" }), false);
});

test("BKG-61 once a class has started, a refusal says a package that had expired before it can't pay, and sends an instructor to an admin for a full room", () => {
  const started = { started: true };
  assert.deepStrictEqual(
    staffBookingRefusal(new ApiError(409, { error: "insufficient_credits" }), "admin", SINGAPORE, started),
    {
      kind: "error",
      message: "This member has no package that can pay for this class. One that had expired before the class can't be used.",
    },
  );
  const full = new ApiError(409, { error: "class_full", waitlist_open: false });
  assert.deepStrictEqual(staffBookingRefusal(full, "instructor", SINGAPORE, started), {
    kind: "full",
    message: "No seats left. Ask an admin to overbook them in.",
    canOverbook: false,
  });
  assert.deepStrictEqual(staffBookingRefusal(full, "admin", SINGAPORE, started), {
    kind: "full",
    message: "No seats left. Overbook?",
    canOverbook: true,
  });
});

test("BKG-62 adding a member marked a no-show tells staff to undo that instead", () => {
  assert.deepStrictEqual(staffBookingRefusal(new ApiError(409, { error: "already_no_show" }), "admin", SINGAPORE), {
    kind: "error",
    message: "This member is on the roster as a no-show. Undo the no-show instead of adding them again.",
  });
});

test("a member whose packages can't pay is explained in staff terms", () => {
  assert.deepStrictEqual(staffBookingRefusal(new ApiError(409, { error: "insufficient_credits" }), "admin", SINGAPORE), {
    kind: "error",
    message: "This member has no package that can pay for this class.",
  });
});

test("an unknown refusal falls back to the status", () => {
  assert.deepStrictEqual(staffBookingRefusal(new ApiError(500, null), "admin", SINGAPORE), {
    kind: "error",
    message: "Couldn't add the member (HTTP 500).",
  });
  assert.deepStrictEqual(staffBookingRefusal(new Error("offline"), "admin", SINGAPORE), {
    kind: "error",
    message: "Network error",
  });
});

/* ── staff pick the member's package ── */

const pkg = (over: Partial<StaffMemberPackage>): StaffMemberPackage => ({
  id: "p",
  name: "10 Class Pass",
  kind: "credit_bundle",
  running: true,
  remaining: 4,
  expires_at: "2031-05-01T00:00:00.000Z",
  activation_end_if_picked: null,
  location: null,
  eligible: true,
  reason: null,
  ...over,
});

test("BKG-36 one or no Eligible package books straight away, with no select", () => {
  const one = pkg({ id: "a" });
  const short = pkg({ id: "b", eligible: false, reason: "insufficient_credits" });
  assert.strictEqual(packagePick({ default_client_package_id: "a", packages: [one, short] }, SINGAPORE), null);
  assert.strictEqual(packagePick({ default_client_package_id: null, packages: [short] }, SINGAPORE), null);
  assert.strictEqual(packagePick({ default_client_package_id: null, packages: [] }, SINGAPORE), null);
});

test("BKG-36 more than one Eligible package offers a select, the Default payer chosen and Ineligible ones greyed with their reason", () => {
  const pick = packagePick({
    default_client_package_id: "run",
    packages: [
      pkg({ id: "away", kind: "unlimited", remaining: null, eligible: false, reason: "location_not_covered", location: { id: "l", name: "Harbour" } }),
      pkg({ id: "run" }),
      pkg({ id: "plan", name: "Monthly Unlimited", kind: "unlimited", remaining: null, running: false, expires_at: null, activation_end_if_picked: "2031-05-10T04:00:00.000Z" }),
      pkg({ id: "short", remaining: 1, running: false, expires_at: null, eligible: false, reason: "insufficient_credits" }),
      pkg({ id: "rule", eligible: false, reason: "not_accepted" }),
      pkg({ id: "late", eligible: false, reason: "plan_expires_before_class" }),
    ],
  }, SINGAPORE);
  assert.ok(pick);
  assert.strictEqual(pick.defaultId, "run");
  assert.deepStrictEqual(
    pick.options.map((o) => [o.id, o.disabled, o.note]),
    [
      ["away", true, "Covers Harbour only"],
      ["run", false, null],
      ["plan", false, "Starts today, runs until 10 May 2031"],
      ["short", true, "Not enough credits"],
      ["rule", true, "Not accepted for this class"],
      ["late", true, "Ends before this class"],
    ],
  );
  assert.strictEqual(pick.options[1]!.label, "10 Class Pass · 4 credits left");
  assert.strictEqual(pick.options[2]!.label, "Monthly Unlimited · Unlimited");
});

test("BKG-58 a package that has expired since the class can be picked, and says when it expired in the select", () => {
  const pick = packagePick(
    {
      default_client_package_id: "run",
      packages: [pkg({ id: "run" }), pkg({ id: "over", expires_at: "2027-01-01T04:00:00.000Z" })],
    },
    SINGAPORE,
    new Date("2027-01-03T04:00:00.000Z"),
  );
  assert.ok(pick);
  assert.strictEqual(pick.defaultId, "run");
  assert.deepStrictEqual(pick.options.map((o) => [o.id, o.disabled, o.note]), [
    ["run", false, null],
    ["over", false, "Expired 1 Jan 2027"],
  ]);
  assert.deepStrictEqual(payingPackageOptions(pick.options).map((o) => o.detail), [undefined, "Expired 1 Jan 2027"]);
});

test("RFD-52 a member's package being refunded is greyed with that reason in the select, and a refused booking says so", () => {
  const pick = packagePick({
    default_client_package_id: "a",
    packages: [pkg({ id: "going", eligible: false, reason: "package_refund_in_progress" }), pkg({ id: "a" }), pkg({ id: "b" })],
  }, SINGAPORE);
  assert.deepStrictEqual(pick!.options.map((o) => [o.id, o.disabled, o.note])[0], ["going", true, "Being refunded"]);
  assert.strictEqual(
    staffRefusalCopy("package_refund_in_progress"),
    "This member's package is being refunded, so it can't be used.",
  );
});

test("RFD-65 a member's package whose payment is disputed is greyed with that reason, and one this tab has no words for still lists", () => {
  const pick = packagePick({
    default_client_package_id: "a",
    packages: [
      pkg({ id: "held", eligible: false, reason: "package_payment_disputed" }),
      pkg({ id: "new", eligible: false, reason: "something_newer" as never }),
      pkg({ id: "a" }),
      pkg({ id: "b" }),
    ],
  }, SINGAPORE);
  assert.deepStrictEqual(pick!.options.slice(0, 2).map((o) => [o.id, o.disabled, o.note]), [
    ["held", true, "Payment disputed"],
    ["new", true, "Can't pay for this class"],
  ]);
  assert.match(staffRefusalCopy("package_payment_disputed")!, /bank is disputing/);
});

test("SCH-04 the capacity fields read attendance capacity and the waitlist apart", () => {
  assert.strictEqual(capacityLine({ waitlist: 5, onlineBooking: 10, buffer: 2 }), "Attendance capacity: 12 · Waitlist: 5");
});

test("ADM-04 a member search that failed says it could not search, and never that no members match", () => {
  const base = { searchable: true, searching: false, failed: false, shown: 0 };
  assert.equal(memberSearchNotice({ ...base, failed: true }), "failed");
  assert.equal(memberSearchNotice({ ...base, failed: true, shown: 3 }), "failed");
  assert.equal(memberSearchNotice(base), "none");
});

test("ADM-04 a member search says searching while it runs, and nothing before a term or when members are listed", () => {
  const base = { searchable: true, searching: false, failed: false, shown: 0 };
  assert.equal(memberSearchNotice({ ...base, searching: true }), "searching");
  assert.equal(memberSearchNotice({ ...base, searching: true, shown: 2 }), null);
  assert.equal(memberSearchNotice({ ...base, searchable: false }), null);
  assert.equal(memberSearchNotice({ ...base, shown: 2 }), null);
});

test("CXL-103 an ended class offers Cancel only if it was recorded after it ended, and only with nobody on it", () => {
  const nobody = { booked: 0, attended: 0, no_show: 0 };
  const recorded = { lifecycle: "active", ended: true, createdAt: "2027-01-03T00:00:00Z", endsAt: "2027-01-01T04:00:00Z" };
  assert.equal(classCancelOffer(recorded, nobody), "offer");
  for (const held of ["booked", "attended", "no_show"] as const) {
    assert.equal(classCancelOffer(recorded, { ...nobody, [held]: 1 }), "bookings_first", held);
  }
  assert.equal(classCancelOffer({ ...recorded, createdAt: "2026-12-01T00:00:00Z" }, nobody), "none");
  assert.equal(classCancelOffer({ ...recorded, lifecycle: "cancelled" }, nobody), "none");
  assert.equal(classCancelOffer({ ...recorded, ended: false }, { ...nobody, booked: 3 }), "offer");
});
