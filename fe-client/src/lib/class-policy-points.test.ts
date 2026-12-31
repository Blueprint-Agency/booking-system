import { test } from "node:test";
import assert from "node:assert/strict";
import { classPolicyPoints, type CancellationPolicy } from "./cancellation-copy.ts";

const NO_SHOW = { label: "No-show", text: "you may lose the credit." };

const policy = (over: Partial<CancellationPolicy> = {}): CancellationPolicy => ({
  class_window_hours: 2,
  pt_window_hours: 12,
  cancel_cap_enabled: true,
  cancel_cap_count: 3,
  cancel_cap_cycle_days: 30,
  ...over,
});

test("the schedule's policy notice states the window, the late rule, the cap and no-shows, one per line", () => {
  assert.deepEqual(classPolicyPoints(policy()), [
    { label: "Cancelling", when: "at least 2 hours before class", text: "you get your credit back." },
    { label: "Late cancellation", when: "under 2 hours before class", text: "you may lose the credit." },
    {
      label: "Limit",
      text: "3 cancellations every 30 days. Past that, you lose the credit even if you cancel early.",
    },
    NO_SHOW,
  ]);
});

test("a daily cap reads as a day, not 1 days", () => {
  // Over the cap the cancel still goes through; only the credit is lost.
  assert.match(
    classPolicyPoints(policy({ cancel_cap_count: 1, cancel_cap_cycle_days: 1 }))[2]!.text,
    /^1 cancellation a day\./,
  );
});

test("with the cap off, nothing is said of one", () => {
  const points = classPolicyPoints(policy({ cancel_cap_enabled: false, class_window_hours: 1 }));
  assert.deepEqual(points, [
    { label: "Cancelling", when: "at least 1 hour before class", text: "you get your credit back." },
    { label: "Late cancellation", when: "under 1 hour before class", text: "you may lose the credit." },
    NO_SHOW,
  ]);
});

test("with no window there is no late cancel to warn of", () => {
  assert.deepEqual(classPolicyPoints(policy({ cancel_cap_enabled: false, class_window_hours: 0 })), [
    { label: "Cancelling", when: "any time before class starts", text: "you get your credit back." },
    NO_SHOW,
  ]);
});

test("a cap of none says the credit never comes back", () => {
  assert.deepEqual(classPolicyPoints(policy({ cancel_cap_count: 0 })), [
    { label: "Cancelling", text: "you can cancel any time before class starts, but you won't get your credit back." },
    NO_SHOW,
  ]);
});

test("the studio's own purchases rule is the last line, and a studio with none shows none", () => {
  const off = policy({ cancel_cap_enabled: false });
  assert.deepEqual(classPolicyPoints(off, "no refunds or transfers.").at(-1), {
    label: "Purchases",
    text: "no refunds or transfers.",
  });
  assert.ok(classPolicyPoints(off).every((p) => p.label !== "Purchases"));
});
