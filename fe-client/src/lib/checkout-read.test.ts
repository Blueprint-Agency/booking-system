import test from "node:test";
import assert from "node:assert/strict";
import { readCheckoutItem } from "./checkout-read.ts";

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

test("PAY-127 a checkout item the server could not answer for is a failed load, never a missing one", async () => {
  for (const status of [429, 500, 503]) {
    await assert.rejects(readCheckoutItem(answer(status, { error: "internal_error" })), String(status));
  }
});

test("PAY-127 a 404 is an item that isn't there, and an answer is read as it is", async () => {
  assert.equal(await readCheckoutItem(answer(404, { error: "workshop_not_found" })), null);
  assert.deepEqual(await readCheckoutItem(answer(200, { class_packages: [] })), { class_packages: [] });
});
