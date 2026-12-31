import { test } from "node:test";
import assert from "node:assert/strict";
import { canAddPhone, phoneToSave } from "./profile-phone.ts";

test("ACC-68 the phone is open only to a member known to have none", () => {
  assert.equal(canAddPhone(""), true);
  assert.equal(canAddPhone("  "), true);
  assert.equal(canAddPhone("+6591234567"), false);
  assert.equal(canAddPhone(null), false, "not loaded, or the read failed");
});

test("ACC-68 a save sends the phone only when there was none and a valid one was typed", () => {
  assert.deepEqual(phoneToSave("", "+6591234567"), { ok: true, patch: { phone: "+6591234567" } });
  assert.deepEqual(phoneToSave("", undefined), { ok: true, patch: {} });
  assert.deepEqual(phoneToSave("+6591234567", "+6598765432"), { ok: true, patch: {} });
  assert.deepEqual(phoneToSave(null, "+6598765432"), { ok: true, patch: {} });
  assert.deepEqual(phoneToSave("", "+65123"), { ok: false });
});
