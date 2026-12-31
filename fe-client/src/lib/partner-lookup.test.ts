import test from "node:test";
import assert from "node:assert/strict";
import { lookupStillWanted, partnerLookupFailure, partnerRefusal } from "./partner-lookup.ts";

const answered = (status: number, body: unknown = null) =>
  Object.assign(new Error(`API error ${status}`), { status, body });

test("PT-170 a partner lookup the backend refused with a 400 is a badly formed email, not a failed lookup", () => {
  assert.equal(partnerLookupFailure(answered(400, { error: "validation_error" })), "invalid_email");
  assert.equal(partnerLookupFailure(answered(400)), "invalid_email");
});

test("PT-221 a lookup's answer counts only while the email it was asked for is the one typed", () => {
  assert.equal(lookupStillWanted("sam@example.test", " sam@example.test "), true);
  assert.equal(lookupStillWanted("sam@example.test", "alex@example.test"), false);
  assert.equal(lookupStillWanted("sam@example.test", ""), false);
});

test("PT-222 a partner the studio cannot book is refused in words", () => {
  assert.match(partnerRefusal("partner_cannot_be_requester") ?? "", /your own partner/);
  assert.match(partnerRefusal("partner_not_active") ?? "", /isn't active/);
  assert.equal(partnerRefusal("internal_error"), null);
  assert.equal(partnerRefusal(null), null);
});

test("PT-170 a partner lookup that failed any other way is a failed lookup, to try again", () => {
  const failures = [
    answered(500, { error: "internal_error" }),
    answered(502),
    answered(503, { error: "maintenance" }),
    answered(404),
    answered(429),
    new TypeError("Failed to fetch"),
    "dropped",
    null,
  ];
  for (const err of failures) assert.equal(partnerLookupFailure(err), "failed", String(err));
});
