import { test } from "node:test";
import assert from "node:assert/strict";
import { packageAlerts, packageKinds, pastReason, workshopKind, workshopStates } from "./customer-profile";

test("CUS-49 a package whose payment the bank wants back says so on its row, beside a refund on its way", () => {
  assert.deepEqual(packageAlerts({ refund_progress: "none", payment_disputed: true }), ["disputed"]);
  assert.deepEqual(packageAlerts({ refund_progress: "processing", payment_disputed: true }), ["refundProcessing", "disputed"]);
  assert.deepEqual(packageAlerts({ refund_progress: "incomplete" }), ["refundIncomplete"]);
  assert.deepEqual(packageAlerts({ refund_progress: "none" }), []);
});

test("CUS-63 a past package says why it is past, and only one whose money went back reads Refunded", () => {
  const past = { voided: false, complimentary: false };
  assert.equal(pastReason({ ...past, standing: "running" }), null);
  assert.equal(pastReason({ ...past, standing: "dormant" }), null);
  assert.equal(pastReason({ ...past, standing: "expired" }), "expired");
  assert.equal(pastReason({ ...past, standing: "used_up" }), "usedUp");
  assert.equal(pastReason({ ...past, standing: "ended" }), "ended");
  assert.equal(pastReason({ ...past, standing: "ended", voided: true }), "refunded");
  assert.equal(pastReason({ standing: "ended", voided: true, complimentary: true }), "ended", "a gift taken back");
});

test("CUS-66 a trial, a gift and an offline sale say so, so that what was paid is not read as a discount", () => {
  const sold = { kind: "credit_bundle", complimentary: false, paid_online: true } as const;
  assert.deepEqual(packageKinds(sold), []);
  assert.deepEqual(packageKinds({ ...sold, complimentary: true, paid_online: false }), ["Gift"], "a gift is not offline");
  assert.deepEqual(packageKinds({ ...sold, paid_online: false }), ["Offline"]);
  assert.deepEqual(packageKinds({ ...sold, kind: "trial", complimentary: true }), ["Trial", "Gift"]);
  assert.deepEqual(packageKinds({ ...sold, kind: "pt", is_trial: true }), ["Trial"]);
  assert.deepEqual([workshopKind({}), workshopKind({ gift: true }), workshopKind({ paid_elsewhere: true })], [null, "Gift", "Offline"]);
});

test("CUS-63 a cancelled workshop's money is chased until its refund is on its way", () => {
  assert.deepEqual(workshopStates({ refund_progress: "none", cancelled: true }), ["notRefunded"]);
  assert.deepEqual(workshopStates({ refund_progress: "processing", cancelled: true }), ["refundProcessing"]);
  assert.deepEqual(workshopStates({ refund_progress: "none", cancelled: false, refunded: true }), ["refunded"]);
  assert.deepEqual(workshopStates({ refund_progress: "none", cancelled: false }), []);
});
