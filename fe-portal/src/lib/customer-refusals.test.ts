import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import { customerEditFailure } from "./customer-refusals";

test("PKG-107 every refusal of a package edit on the customer page is a sentence, never an HTTP status", () => {
  for (const code of [
    "balance_cannot_go_negative",
    "balance_unchanged",
    "home_location_plan_not_live",
    "home_location_unchanged",
    "class_package_not_active",
    "pt_package_not_active",
    "instructor_not_active",
    "location_not_found",
  ]) {
    assert.doesNotMatch(customerEditFailure(new ApiError(400, { error: code })), /HTTP|failed/, code);
  }
});

test("PKG-107 a refusal with no sentence here shows the server's own, then the status", () => {
  assert.equal(customerEditFailure(new ApiError(400, { error: "other", message: "Because." })), "Because.");
  assert.equal(customerEditFailure(new ApiError(500, null)), "Update failed (HTTP 500).");
  assert.equal(customerEditFailure(new TypeError("Failed to fetch")), "Update failed.");
});
