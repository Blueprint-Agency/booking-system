import test from "node:test";
import assert from "node:assert/strict";
import { ptCancelFailure } from "./pt-cancel-failure.ts";

const answered = (status: number, body: unknown = null) =>
  Object.assign(new Error(`API error ${status}`), { status, body });

test("PT-220 a refused private session cancel gives the reason, and never blames the connection", () => {
  assert.match(ptCancelFailure(answered(409, { error: "booking_attended" }), 12), /marked as attended/);
  for (const error of ["cannot_cancel", "not_cancellable", "pt_request_not_found", "pt_session_not_found"]) {
    assert.match(ptCancelFailure(answered(409, { error }), 12), /can no longer be cancelled/, error);
  }
  const message = "That isn't a private session request.";
  assert.equal(ptCancelFailure(answered(400, { error: "invalid_request", message }), 12), message);
  assert.match(ptCancelFailure(answered(429, { error: "too_many_requests" }), 12), /Wait a minute/);
  for (const err of [answered(403, { error: "forbidden" }), answered(500, { error: "internal_error" })]) {
    assert.doesNotMatch(ptCancelFailure(err, 12), /connection|_/);
  }
});

test("PT-220 a cancel past the window names the window the server applied, and a dropped connection says so", () => {
  const late = { error: "cancellation_window_passed", window_hours: 24 };
  assert.match(ptCancelFailure(answered(422, late), 12), /within 24 hours/);
  assert.match(ptCancelFailure(answered(422, { error: "cancellation_window_passed" }), null), /contact the studio/);
  assert.match(ptCancelFailure(new TypeError("Failed to fetch"), 12), /check your connection/);
});
