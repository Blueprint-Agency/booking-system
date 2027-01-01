import { test } from "node:test";
import assert from "node:assert/strict";
import { movementText, noMovementsText, type CreditMovement } from "./credit-history.ts";

test("CRD-32 an empty history that starts partway says earlier activity isn't listed; an unused package's says nothing has moved", () => {
  assert.equal(
    noMovementsText({ starts_partway: true }, "1 Mar 2027"),
    "This record starts on 1 Mar 2027. Any earlier activity on this package isn't listed here.",
  );
  assert.equal(noMovementsText({ starts_partway: false }, "1 Mar 2027"), "Nothing has moved on this package yet.");
  // A backend that does not send the field yet.
  assert.equal(noMovementsText({}, "1 Mar 2027"), "Nothing has moved on this package yet.");
});

// My packages' Credit history: "where did my credits go", one line per movement.

const booked: CreditMovement = {
  id: "m1",
  at: "2026-10-07T01:00:00.000Z",
  cause: "booked",
  delta: -1,
  balance_after: 4,
  actor: "member",
  booking: { id: "b1", kind: "class", title: "Hatha", starts_at: "2026-10-08T01:00:00.000Z", cancelled_late: null },
};

test("CRD-27 booked and returned read with their signed amount and the balance after", () => {
  assert.deepEqual(movementText(booked, "credit"), { text: "Booked · -1", balance: 4 });
  assert.deepEqual(movementText({ ...booked, cause: "returned", delta: 1, balance_after: 5 }, "credit"), {
    text: "Returned · +1",
    balance: 5,
  });
});

test("PKG-127 a class the studio moved between packages reads as moved, never as cancelled or booked", () => {
  const moved = { ...booked, actor: "staff" as const, package_changed: true };
  assert.deepEqual(movementText(moved, "credit"), { text: "Moved from another package · -1", balance: 4 });
  assert.equal(movementText({ ...moved, cause: "returned", delta: 1 }, "credit").text, "Moved to another package · +1");
});

test("CRD-27 a credit kept says why, without an amount", () => {
  const kept = { ...booked, cause: "kept" as const, delta: 0 };
  assert.equal(movementText({ ...kept, booking: { ...booked.booking!, cancelled_late: true } }, "credit").text, "Late cancel · credit not returned");
  assert.equal(movementText({ ...kept, booking: { ...booked.booking!, cancelled_late: false } }, "credit").text, "Over the cancellation limit · credit not returned");
  assert.equal(movementText({ ...kept, actor: "staff" }, "credit").text, "Cancelled by the studio · credit not returned");
  assert.equal(movementText({ ...kept, cause: "no_show" }, "session").text, "No-show · session not returned");
});

test("CRD-27 an expiry takes what was left, leaving nothing to use", () => {
  const expired = { ...booked, cause: "expired" as const, delta: 0, balance_after: 3, booking: null, actor: "system" as const };
  assert.deepEqual(movementText(expired, "credit"), { text: "Expired · -3", balance: 0 });
  assert.deepEqual(movementText({ ...expired, balance_after: 0 }, "credit"), { text: "Expired", balance: 0 });
});

test("CRD-27 the studio's adjustments and private session requests", () => {
  const adjusted = { ...booked, cause: "adjusted" as const, delta: 2, balance_after: 6, booking: null, actor: "staff" as const };
  assert.equal(movementText(adjusted, "credit").text, "Adjusted by the studio · +2");
  assert.equal(movementText({ ...adjusted, delta: 0 }, "credit").text, "Updated by the studio");
  assert.equal(movementText({ ...booked, cause: "pt_requested" }, "session").text, "Session requested · -1");
  assert.equal(movementText({ ...booked, cause: "pt_returned", delta: 1 }, "session").text, "Request cancelled · +1");
});
