import test from "node:test";
import assert from "node:assert/strict";
import { classDraft, draftEdited, type EditableClass } from "./class-draft";

const SINGAPORE = "Asia/Singapore";

const stored = (over: Partial<EditableClass> = {}): EditableClass => ({
  class_type: { id: "type", name: "Flow" },
  main_instructor_id: "main",
  instructor_pay_sgd: 40,
  supporting_instructors: [{ id: "helper", name: "Helper", pay_sgd: null }],
  location: { id: "loc", name: "Studio" },
  room: { id: "room", name: "Room" },
  starts_at: "2026-08-12T01:00:00.000Z",
  ends_at: "2026-08-12T02:00:00.000Z",
  capacity_online: 10,
  capacity_waitlist: 5,
  capacity_buffer: 2,
  package_rule: { mode: "all", packages: [] },
  ...over,
});

test("the form reads a class on the studio's clock", () => {
  const d = classDraft(SINGAPORE, stored());
  assert.deepEqual([d.date, d.startTime, d.endTime], ["2026-08-12", "09:00", "10:00"]);
  assert.equal(d.mainPay, "40");
  assert.deepEqual(d.supporting, [{ instructorId: "helper", pay: "" }]);
});

test("SCH-86 an untouched form follows a refresh; one half typed in does not", () => {
  const filledFrom = stored();
  const untouched = classDraft(SINGAPORE, filledFrom);
  assert.equal(draftEdited(SINGAPORE, untouched, filledFrom), false);

  assert.equal(draftEdited(SINGAPORE, { ...untouched, mainPay: "4" }, filledFrom), true);
  assert.equal(draftEdited(SINGAPORE, { ...untouched, startTime: "09:3" }, filledFrom), true);
  assert.equal(
    draftEdited(SINGAPORE, { ...untouched, capacity: { ...untouched.capacity, buffer: 3 } }, filledFrom),
    true,
  );
  assert.equal(
    draftEdited(SINGAPORE, { ...untouched, supporting: [{ instructorId: "helper", pay: "20" }] }, filledFrom),
    true,
  );
});
