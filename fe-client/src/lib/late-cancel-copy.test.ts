import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLASS_MOVED_LINE,
  LATE_CANCEL_LINE,
  bookingCancelLine,
  canCancelClass,
  cancelDeadlineLine,
  classBookingNotice,
  classBookingPolicy,
  classCancelNotice,
  classCancelResult,
  isLate,
  ptCancelPrompt,
  ptPolicyNote,
  spentNothing,
  type CancelPreview,
  type CancellationPolicy,
} from "./cancellation-copy.ts";

/**
 * Late cancellation and the Cancellation Cap switch: a member can
 * cancel a class until it starts; inside its window the cancel is late and the
 * credit stays spent; with the cap off every cancel in time returns, and
 * nothing mentions a cap.
 */

const policy = (over: Partial<CancellationPolicy> = {}): CancellationPolicy => ({
  class_window_hours: 24,
  pt_window_hours: 24,
  cancel_cap_enabled: true,
  cancel_cap_count: 10,
  cancel_cap_cycle_days: 30,
  ...over,
});

const preview = (over: Partial<CancelPreview> = {}): CancelPreview => ({
  late: false,
  credit_back: true,
  credits: 1,
  unlimited: false,
  ...over,
});

const capOff = policy({ cancel_cap_enabled: false });

test("CXL-39 a class can be cancelled until it starts, and past its deadline the cancel is late", () => {
  const now = Date.parse("2026-09-25T10:00:00Z");
  assert.equal(canCancelClass(new Date(now + 60_000).toISOString(), now), true);
  assert.equal(canCancelClass(new Date(now).toISOString(), now), false, "at the start it is too late");
  assert.equal(isLate(new Date(now - 1).toISOString(), now), true);
  // Exactly at the deadline is in time — the server's `now <= cutoff`.
  assert.equal(isLate(new Date(now).toISOString(), now), false);
});

test("CXL-39 the dialog warns before a late cancel, and says what a late cancel cost after it", () => {
  assert.equal(classCancelNotice(policy(), false, preview({ late: true, credit_back: false })), LATE_CANCEL_LINE);
  assert.equal(LATE_CANCEL_LINE, "This is a late cancellation — your credit won't be returned.");
  assert.equal(
    classCancelResult("forfeited", 1, true).text,
    "Booking cancelled · a late cancellation, so the credit wasn't returned.",
  );
  assert.match(classCancelResult("forfeited", 1, false).text, /used up your cancellations/);
  assert.equal(classCancelResult("credit_returned", 2, false).text, "Booking cancelled · 2 credits returned.");
});

test("CXL-43 the dialog says what the preview says: back, over the cap, or an Unlimited late cancel", () => {
  assert.equal(
    classCancelNotice(policy(), false, preview()),
    "You'll get your 1 credit back. It counts toward your 10 cancellations every 30 days.",
  );
  assert.equal(
    classCancelNotice(policy(), false, preview({ credit_back: false })),
    "You've used up your cancellations this cycle (10 cancellations every 30 days), so your credit won't be returned.",
  );
  const unlimited = classCancelNotice(policy(), true, preview({ late: true, credit_back: false, credits: 0, unlimited: true }));
  assert.match(unlimited, /^This is a late cancellation\. This frees your place\./);
  assert.doesNotMatch(unlimited, /credit won't be returned/);
});

test("CXL-87 a booking with no package recorded is never told a credit comes back, is lost, or that a plan paid", () => {
  assert.equal(spentNothing({ package_kind: null, credits_used: 0 }), true);
  assert.equal(spentNothing({ package_kind: "credit_bundle", credits_used: 0 }), true);
  assert.equal(spentNothing({ package_kind: "credit_bundle", credits_used: 1 }), false);

  const none = preview({ credits: 0, credit_back: false });
  const plain = "This frees your place. There's no credit to return for this booking.";
  assert.equal(classCancelNotice(capOff, false, none, false, true), plain);
  assert.equal(classCancelNotice(capOff, false, { ...none, late: true }, false, true), `This is a late cancellation. ${plain}`);
  assert.equal(
    classCancelNotice(policy(), false, none, false, true),
    `${plain} It still counts toward your 10 cancellations every 30 days.`,
  );
  // The preview could not be read: the general rule would promise a credit.
  assert.equal(classCancelNotice(capOff, false, null, false, true), plain);
  assert.equal(classCancelNotice(null, false, null, false, true), plain);
  assert.equal(classCancelNotice(capOff, false, none, true, true), CLASS_MOVED_LINE);

  for (const outcome of ["n_a", "forfeited"]) {
    assert.deepEqual(classCancelResult(outcome, 0, false), { tone: "ok", text: "Booking cancelled." });
  }
});

test("CXL-86 a credit that comes back to a package that has ended is said to be no use, before the cancel and after", () => {
  assert.equal(
    classCancelNotice(capOff, false, preview({ package_ended: true }), true),
    "The studio changed the time, so you can cancel free until it starts. " +
      "Your 1 credit goes back to a package that has ended, so you can't use it again.",
  );
  assert.equal(
    classCancelNotice(capOff, false, preview({ credits: 2, package_ended: true })),
    "Your 2 credits go back to a package that has ended, so you can't use them again.",
  );
  assert.deepEqual(classCancelResult("credit_returned", 1, false, true), {
    tone: "warn",
    text: "Booking cancelled · 1 credit returned, but its package has ended, so you can't use it.",
  });
  assert.equal(
    classCancelResult("credit_returned", 2, false, true).text,
    "Booking cancelled · 2 credits returned, but their package has ended, so you can't use them.",
  );
});

test("CXL-42 with the cap off nothing mentions a cap", () => {
  const sentences = [
    classBookingPolicy(capOff),
    classBookingPolicy({ ...capOff, class_window_hours: 6 }),
    classCancelNotice(capOff, false, preview()),
    classCancelNotice(capOff, true, preview({ credits: 0, unlimited: true, credit_back: false })),
    classCancelNotice(capOff, false),
    ptCancelPrompt("scheduled", capOff),
    ptPolicyNote(capOff),
  ];
  for (const s of sentences) assert.doesNotMatch(s, /cancellations? every|used up|this cycle/, s);
  assert.equal(classCancelNotice(capOff, false, preview()), "You'll get your 1 credit back.");
  assert.match(classBookingPolicy(capOff), /^Cancel a class up to 24 hours before it starts and your credit comes back\./);
});

test("CXL-39 the booking sentence says a later cancel is allowed but late", () => {
  assert.match(classBookingPolicy(policy()), /late cancellation: allowed until the class starts, but the credit isn't returned/);
  // With no window every cancel before the start is in time: there is no "later".
  assert.doesNotMatch(classBookingPolicy(policy({ class_window_hours: 0 })), /late/);
});

test("CXL-73 booking a class already inside its window says plainly that a cancel won't return the credit", () => {
  const now = Date.parse("2026-09-25T10:00:00Z");
  const startsIn = (hours: number, credit_cost = 1) => ({
    starts_at: new Date(now + hours * 3_600_000).toISOString(),
    credit_cost,
  });

  assert.equal(
    classBookingNotice(policy(), startsIn(2), false, now),
    "This class starts within 24 hours, so cancelling this booking won't return your credit.",
  );
  assert.match(classBookingNotice(policy(), startsIn(2, 3), false, now), /won't return your 3 credits\.$/);
  // Exactly at the deadline is in time, as the server judges it.
  assert.equal(classBookingNotice(policy(), startsIn(24), false, now), classBookingPolicy(policy()));
  // With no window nothing is late before the start.
  const noWindow = policy({ class_window_hours: 0 });
  assert.equal(classBookingNotice(noWindow, startsIn(0.1), false, now), classBookingPolicy(noWindow));
  // No package picked yet: the general rule.
  assert.equal(classBookingNotice(policy(), startsIn(2), null, now), classBookingPolicy(policy()));
});

test("CXL-73 on an Unlimited plan the notice never says a credit comes back or is lost", () => {
  const now = Date.parse("2026-09-25T10:00:00Z");
  const soon = { starts_at: new Date(now + 3_600_000).toISOString(), credit_cost: 1 };
  const later = { starts_at: new Date(now + 48 * 3_600_000).toISOString(), credit_cost: 1 };

  assert.equal(
    classBookingNotice(capOff, soon, true, now),
    "This class starts within 24 hours, so cancelling this booking would be a late cancellation. " +
      "Your Unlimited plan isn't charged a credit for it, so there's none to lose.",
  );
  assert.equal(
    classBookingNotice(policy(), later, true, now),
    "Cancel up to 24 hours before it starts to avoid a late cancellation. " +
      "Your Unlimited plan isn't charged a credit for it, so there's none to lose. " +
      "Cancelling still counts toward your 10 cancellations every 30 days.",
  );
});

test("CXL-80 a booking whose class the studio moved says once that it is free to cancel, and nothing of lateness or a cap", () => {
  const free = "The studio changed the time, so you can cancel free until it starts.";
  assert.equal(CLASS_MOVED_LINE, free);

  const now = Date.parse("2026-09-25T10:00:00Z");
  const past = "2026-09-25T09:00:00Z";
  assert.equal(bookingCancelLine({ cancel_deadline: past, class_moved: true }, "6:00 PM", now), free);
  assert.equal(bookingCancelLine({ cancel_deadline: past, class_moved: false }, "6:00 PM", now), cancelDeadlineLine(true, "6:00 PM"));
  assert.equal(bookingCancelLine({ cancel_deadline: past }, "6:00 PM", now), cancelDeadlineLine(true, "6:00 PM"));

  const said = [
    [classCancelNotice(policy(), false, preview(), true), `${free} You'll get your 1 credit back.`],
    [classCancelNotice(policy({ cancel_cap_count: 0 }), false, preview({ credits: 2 }), true), `${free} You'll get your 2 credits back.`],
    [
      classCancelNotice(policy(), true, preview({ unlimited: true, credits: 0, credit_back: false }), true),
      `${free} Your Unlimited Plan wasn't charged for this class, so there's nothing to return.`,
    ],
    // The preview could not be read.
    [classCancelNotice(policy(), false, null, true), free],
  ];
  for (const [actual, expected] of said) {
    assert.equal(actual, expected);
    assert.doesNotMatch(actual!, /late cancellation|counts toward|every 30 days/);
  }
});

test("CXL-43 an upcoming booking says until when a cancel is in time", () => {
  assert.equal(cancelDeadlineLine(false, "Tue 3 Oct · 6:00 PM"), "Cancel by Tue 3 Oct · 6:00 PM to avoid a late cancellation.");
  assert.equal(cancelDeadlineLine(true, "Tue 3 Oct · 6:00 PM"), "Cancelling now is a late cancellation.");
});
