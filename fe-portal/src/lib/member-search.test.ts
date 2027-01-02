import { test } from "node:test";
import assert from "node:assert/strict";
import type { StaffMemberPackage } from "./class-seats";
import { matchRange, memberCountLine, memberRow, phoneMatchRange, type ClassMemberMatch } from "./member-search";

const ZONE = "Asia/Singapore";

const marked = (text: string, term: string, find = matchRange) => {
  const range = find(text, term);
  return range && text.slice(...range);
};

test("CHK-49 the letters that matched are found where a word starts with them, else anywhere", () => {
  assert.deepEqual(matchRange("Alfa Fauzi", "fa"), [5, 7]);
  assert.deepEqual(matchRange("Alfa Ng", "fa"), [2, 4]);
  assert.deepEqual(matchRange("Tan Mei-Li", "li"), [8, 10]);
  assert.equal(matchRange("Ben Castillo", "fa"), null);
  assert.equal(matchRange("Ben Castillo", "  "), null);
});

test("CHK-49 a match ignores case and keeps accents, as the server's does, and reads punctuation as typed", () => {
  assert.equal(marked("FARID Hassan", " farid h "), "FARID H");
  assert.equal(marked("Élodie Roux", "élo"), "Élo");
  assert.equal(matchRange("Élodie Roux", "elo"), null);
  assert.equal(matchRange("Farid Hassan", "f.r"), null);
  assert.equal(marked("A. (Bo) Lim", "(bo)"), "(Bo)");
});

test("CHK-49 a phone is marked by its digits, however either side is spaced", () => {
  const phone = (stored: string, term: string) => marked(stored, term, phoneMatchRange);
  assert.equal(phone("+65 8000 0012", "80000012"), "8000 0012");
  assert.equal(phone("+65 8000 0012", "0012"), "0012");
  assert.equal(phone("80000012", "+65 8000 0012"), "80000012");
  assert.equal(phone("+447000000055", "07000 000055"), "7000000055");
  assert.equal(phone("+65 8000 0012", "9999"), null);
  assert.equal(phone("+65 8000 0012", "ana"), null);
});

const pack = (over: Partial<StaffMemberPackage> = {}): StaffMemberPackage => ({
  id: "p1",
  name: "10 Class Pack",
  kind: "credit_bundle",
  running: true,
  remaining: 6,
  expires_at: "2027-05-08T16:30:00.000Z",
  activation_end_if_picked: null,
  location: null,
  eligible: true,
  reason: null,
  ...over,
});
const match = (over: Partial<ClassMemberMatch> = {}): ClassMemberMatch => ({
  id: "m1",
  name: "Farid Hassan",
  photo_url: null,
  phone: "+65 8000 0012",
  matched_by: "name",
  on_class: null,
  package: pack(),
  eligible_packages: 1,
  reason: null,
  ...over,
});
const NOW = new Date("2027-01-03T04:00:00.000Z");
const row = (over: Partial<ClassMemberMatch> = {}) => memberRow(match(over), ZONE, NOW);

test("CHK-48 a member who can be added shows what would pay", () => {
  assert.deepEqual(row(), {
    action: { kind: "add" },
    line: { text: "10 Class Pack · 6 credits left", warn: false },
    matchedBy: null,
  });
  const plan = pack({ name: "Unlimited 12", kind: "unlimited", remaining: null });
  assert.equal(row({ package: plan }).line?.text, "Unlimited 12 · until 9 May 2027");
  assert.equal(row({ eligible_packages: 3 }).line?.text, "10 Class Pack · 6 credits left · +2 more");
});

test("CHK-48 a package not started yet says adding starts it", () => {
  const dormant = pack({ running: false, expires_at: null, remaining: 1 });
  assert.equal(row({ package: dormant }).line?.text, "10 Class Pack · 1 credit left · not started, adding starts it today");
});

test("CHK-48 a package that has expired since the class and can still pay says when it expired, and offers Add", () => {
  const over = { expires_at: "2027-01-01T04:00:00.000Z" };
  assert.deepEqual(row({ package: pack(over) }), {
    action: { kind: "add" },
    line: { text: "10 Class Pack · 6 credits left · Expired 1 Jan 2027", warn: false },
    matchedBy: null,
  });
  const plan = pack({ ...over, name: "Unlimited 12", kind: "unlimited", remaining: null });
  assert.equal(row({ package: plan }).line?.text, "Unlimited 12 · Expired 1 Jan 2027");
});

test("CHK-48 nothing that can pay gives the reason and no Add, and holding nothing is told apart", () => {
  const reasons = {
    no_package: "No package",
    no_package_for_class: "No package for this class",
    not_accepted: "Package not accepted",
    package_refund_in_progress: "Being refunded",
    package_payment_disputed: "Payment disputed",
    location_not_covered: "Doesn't cover this location",
    plan_expires_before_class: "Ends before this class",
    insufficient_credits: "Not enough credits",
  } as const;
  for (const [reason, text] of Object.entries(reasons)) {
    assert.deepEqual(row({ package: null, eligible_packages: 0, reason: reason as keyof typeof reasons }), {
      action: { kind: "none" },
      line: { text, warn: true },
      matchedBy: null,
    });
  }
});

test("CHK-48 a member on the class says Booked or No-show, whatever their packages say", () => {
  assert.deepEqual(row({ on_class: "booked", package: null, reason: "no_package" }), {
    action: { kind: "on_class", label: "Booked" },
    line: null,
    matchedBy: null,
  });
  assert.deepEqual(row({ on_class: "no_show" }).action, { kind: "on_class", label: "No-show" });
});

test("CHK-49 a match on something the row does not show is said in words", () => {
  assert.equal(row({ matched_by: "email" }).matchedBy, "Matched by email");
  assert.equal(row({ matched_by: "phone" }).matchedBy, null);
  assert.equal(row({ matched_by: "phone", phone: undefined }).matchedBy, "Matched by phone number");
});

test("CHK-49 the count says when there are more matches than rows", () => {
  assert.equal(memberCountLine(1, false), "1 member found.");
  assert.equal(memberCountLine(4, false), "4 members found.");
  assert.equal(memberCountLine(10, true), "Showing the first 10. Keep typing to narrow it down.");
});
