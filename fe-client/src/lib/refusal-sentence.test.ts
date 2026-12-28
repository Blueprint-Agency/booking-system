import test from "node:test";
import assert from "node:assert/strict";
import { refusalSentence } from "./refusal-sentence.ts";

const answered = (status: number, body: unknown = null) =>
  Object.assign(new Error(`API error ${status}`), { status, body });

test("BKG-56 a member over a daily limit reads the server's own sentence", () => {
  const message = "You've made and cancelled classes many times today. Try again tomorrow, or ask the studio to book for you.";
  assert.equal(refusalSentence(answered(429, { error: "too_many_requests", message })), message);
});

test("BKG-56 a limit that comes with no sentence still says to wait", () => {
  for (const error of ["rate_limited", "too_many_requests"]) {
    assert.match(refusalSentence(answered(429, { error })) ?? "", /Wait a minute/);
    assert.match(refusalSentence(answered(429, { error, message: error })) ?? "", /Wait a minute/);
  }
});

test("BKG-56 a server fault, a bare code or a dropped connection has nothing to show", () => {
  for (const err of [
    answered(500, { error: "internal_error", message: "relation does not exist" }),
    answered(409, { error: "class_full" }),
    answered(409, { error: "class_full", message: "class_full" }),
    answered(400, { success: false, error: { issues: [] } }),
    answered(404),
    answered(429, "Too Many Requests"),
    new TypeError("Failed to fetch"),
    null,
  ]) {
    assert.equal(refusalSentence(err), null);
  }
});
