import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { signInStepError } from "./sign-in-step";

describe("a refused sign-in email step", () => {
  test("STF-60 an email that is not staff here is said to be not registered, by name, and pointed at an admin", () => {
    const said = signInStepError(404, { error: "account_not_found" }, "someone@example.com");
    assert.match(said, /^someone@example\.com is not registered as staff at this studio\./);
    assert.match(said, /ask a studio admin to invite you/);
  });

  test("only that refusal says so: a spent budget, a malformed email and anything else keep their own words", () => {
    for (const [status, body] of [
      [429, { error: "too_many_requests" }],
      [403, { error: "password_link_refused" }],
      [400, { error: "invalid_request" }],
      [404, { error: "tenant_not_found" }],
      [500, null],
    ] as const) {
      assert.doesNotMatch(signInStepError(status, body, "a@b.test"), /not registered/, `${status}`);
    }
    assert.match(signInStepError(429, null, "a@b.test"), /Too many attempts/);
    assert.match(signInStepError(403, { error: "password_link_refused" }, "a@b.test"), /Too many attempts/);
    assert.match(signInStepError(400, null, "a@b.test"), /valid email/);
  });
});
