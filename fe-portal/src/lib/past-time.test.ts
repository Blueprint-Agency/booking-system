import test from "node:test";
import assert from "node:assert";
import { confirmPast } from "./past-time";

const SG = "Asia/Singapore";
const NOW = new Date("2027-01-03T04:00:00Z");
const at = (start: string) => ({ startsAt: new Date(start), endsAt: new Date(Date.parse(start) + 3_600_000) });

test("SCH-103 staff are asked once before a class or session already over is sent, and a no sends nothing", async () => {
  const asked: string[] = [];
  const answer = (yes: boolean) => (m: string) => (asked.push(m), yes);

  assert.deepEqual(await confirmPast("class", SG, at("2027-01-01T03:00:00Z"), NOW, answer(true)), { allow_past: true });
  assert.equal(await confirmPast("session", SG, at("2026-01-02T03:00:00Z"), NOW, answer(false)), null);
  assert.deepEqual(asked, [
    "This class is in the past: Fri 1 Jan, 11:00am. Add it anyway?",
    "This session is in the past: Fri 2 Jan 2026, 11:00am. Add it anyway?",
  ]);
});

test("SCH-103 one still running or to come is sent as before, unasked", async () => {
  const never = () => assert.fail("nothing to ask");
  assert.deepEqual(await confirmPast("class", SG, at("2027-01-03T03:30:00Z"), NOW, never), {});
  assert.deepEqual(await confirmPast("class", SG, at("2027-02-01T03:00:00Z"), NOW, never), {});
});
