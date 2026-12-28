import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { answeredElsewhere } from "./failed-read";
import {
  currentSetupStep,
  goToSetupStep,
  groupedKey,
  noteTwoFactorSetup,
  onSetupStep,
  setupStepIn,
  twoFactorError,
} from "./two-factor-setup";

afterEach(() => goToSetupStep(null));

const refusal = (next?: string) => ({ error: "two_factor_setup_required", next });

test("AUTH-45 the super portal's two-factor refusal names the step the screen shows", () => {
  assert.equal(setupStepIn(403, refusal("confirm_email")), "confirm_email");
  assert.equal(setupStepIn(403, refusal("set_up")), "set_up");
  assert.equal(setupStepIn(403, refusal("sign_in")), "sign_in");
});

test("AUTH-45 a step this page does not know sends the operator to sign in again, never to a dead end", () => {
  assert.equal(setupStepIn(403, refusal("something_new")), "sign_in");
  assert.equal(setupStepIn(403, refusal()), "sign_in");
});

test("AUTH-45 no other answer is that refusal", () => {
  assert.equal(setupStepIn(403, { error: "forbidden" }), null);
  assert.equal(setupStepIn(404, refusal("set_up")), null);
  assert.equal(setupStepIn(403, null), null);
});

test("AUTH-45 any refused call moves the screen, once, and a page that heard it draws no failure of its own", () => {
  const seen: Array<string | null> = [];
  const stop = onSetupStep(() => seen.push(currentSetupStep()));
  assert.equal(noteTwoFactorSetup(404, { error: "not_found" }), false);
  assert.equal(noteTwoFactorSetup(403, refusal("confirm_email")), true);
  assert.equal(noteTwoFactorSetup(403, refusal("confirm_email")), true);
  goToSetupStep(null);
  stop();
  assert.deepEqual(seen, ["confirm_email", null]);
  assert.equal(answeredElsewhere({ status: 403, body: refusal("confirm_email") }), true);
});

test("AUTH-45 a refused code says what to do about it", () => {
  assert.match(twoFactorError(400, { error: "invalid_otp" }), /isn’t right/);
  assert.match(twoFactorError(400, { error: "otp_expired" }), /new one/);
  assert.match(twoFactorError(429, { error: "too_many_requests", retry_after: 840 }), /14 minutes/);
  assert.match(twoFactorError(429, null), /a minute/);
  assert.match(twoFactorError(500, null), /try again/);
});

test("a key is shown in groups of four", () => {
  assert.equal(groupedKey("ABCDEFGHIJ"), "ABCD EFGH IJ");
  assert.equal(groupedKey("ABCDEFGH"), "ABCD EFGH");
});
