import { test } from "node:test";
import assert from "node:assert/strict";
import { attendanceLine, leftToUse, type GlancePackage } from "./profile-glance";

const pack = (over: Partial<GlancePackage> = {}): GlancePackage => ({
  kind: "credit_bundle",
  credits_or_sessions_remaining: 6,
  expires_at: "2027-03-03T15:59:59.000Z",
  ...over,
});

test("CUS-48 what is left adds up credits and private sessions apart, and names the soonest end", () => {
  assert.deepEqual(
    leftToUse([
      pack(),
      pack({ kind: "trial", credits_or_sessions_remaining: 1, expires_at: "2027-01-10T15:59:59.000Z" }),
      pack({ kind: "pt", credits_or_sessions_remaining: 1, expires_at: null }),
    ]),
    { value: "7 credits · 1 PT session", firstEnds: "2027-01-10T15:59:59.000Z", onHold: 0 },
  );
});

test("CUS-48 a package with no count is unlimited, and one not started has no end", () => {
  assert.deepEqual(leftToUse([pack({ kind: "unlimited", credits_or_sessions_remaining: null, expires_at: null })]), {
    value: "Unlimited",
    firstEnds: null,
    onHold: 0,
  });
});

test("CUS-49 a disputed package is counted as on hold, never as left to use", () => {
  assert.deepEqual(leftToUse([pack({ payment_disputed: true })]), {
    value: "Nothing usable",
    firstEnds: null,
    onHold: 1,
  });
  assert.equal(leftToUse([pack(), pack({ payment_disputed: true })])?.value, "6 credits");
});

test("CUS-48 no current package is said apart from an empty one", () => {
  assert.equal(leftToUse([]), null);
  assert.equal(leftToUse([pack({ credits_or_sessions_remaining: 0 })])?.value, "0 credits");
});

test("CUS-50 attendance is one line, with no-shows and late cancels marked only when there are some", () => {
  assert.deepEqual(attendanceLine({ attended: 0, no_shows: 0, late_cancels: 0 }), {
    value: "No visits yet",
    parts: [{ text: "No no-shows or late cancels", warn: false }],
  });
  assert.deepEqual(attendanceLine({ attended: 24, no_shows: 1, late_cancels: 0 }), {
    value: "24 attended",
    parts: [
      { text: "1 no-show", warn: true },
      { text: "0 late cancels", warn: false },
    ],
  });
});
