import test from "node:test";
import assert from "node:assert/strict";
import {
  classDraft,
  classPatch,
  draftEdited,
  startedClassDraft,
  type ClassDraft,
  type EditableClass,
} from "./class-draft";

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

test("SCH-87 a save sends only the fields edited here, so one another admin changed meanwhile is not put back", () => {
  const filledFrom = stored();
  const form = classDraft(SINGAPORE, filledFrom);
  const patch = (over: Partial<ClassDraft>) => classPatch(SINGAPORE, { ...form, ...over }, filledFrom);

  assert.deepEqual(patch({}), {});
  assert.deepEqual(patch({ classTypeId: "other" }), { class_type_id: "other" });
  assert.deepEqual(patch({ roomId: "big" }), { room_id: "big" });
  assert.deepEqual(patch({ locationId: "loc-2", roomId: "room-2" }), { location_id: "loc-2", room_id: "room-2" });
  assert.deepEqual(patch({ endTime: "10:30" }), { ends_at: "2026-08-12T02:30:00.000Z" });
  assert.deepEqual(patch({ capacity: { ...form.capacity, waitlist: 0 } }), { capacity_waitlist: 0 });
  assert.deepEqual(patch({ packageRule: { mode: "only", packageIds: ["p"] } }), {
    package_rule: { mode: "only", package_ids: ["p"] },
  });
});

test("SCH-87 pay is sent when it was edited, and with a new main instructor, whose pay it then is", () => {
  const filledFrom = stored();
  const form = classDraft(SINGAPORE, filledFrom);
  const patch = (over: Partial<ClassDraft>) => classPatch(SINGAPORE, { ...form, ...over }, filledFrom);

  assert.deepEqual(patch({ mainPay: "55.5" }), { instructor_pay_sgd: 55.5 });
  assert.deepEqual(patch({ mainPay: " " }), { instructor_pay_sgd: null });
  assert.deepEqual(patch({ mainInstructorId: "new" }), { main_instructor_id: "new", instructor_pay_sgd: 40 });

  // The list goes whole once edited, but a row's pay only where it was typed:
  // Finance may have priced the others since.
  assert.deepEqual(
    patch({ supporting: [...form.supporting, { instructorId: "second", pay: "" }, { instructorId: "third", pay: "20" }] }),
    {
      supporting_instructors: [
        { instructor_id: "helper" },
        { instructor_id: "second", pay_sgd: null },
        { instructor_id: "third", pay_sgd: 20 },
      ],
    },
  );
  assert.deepEqual(patch({ supporting: [{ instructorId: "helper", pay: "15" }] }), {
    supporting_instructors: [{ instructor_id: "helper", pay_sgd: 15 }],
  });
  assert.deepEqual(patch({ supporting: [] }), { supporting_instructors: [] });
});

test("SCH-91 once its class has started a form sends only who taught it, with the pay of whoever is new to their place", () => {
  const filledFrom = stored({ supporting_instructors: [{ id: "helper", name: "Helper", pay_sgd: 10 }] });
  const form = classDraft(SINGAPORE, filledFrom);
  const locked = (over: Partial<ClassDraft>) => startedClassDraft(SINGAPORE, { ...form, ...over }, filledFrom);
  const patch = (over: Partial<ClassDraft>) => classPatch(SINGAPORE, locked(over), filledFrom);

  // Typed before the start, and stored again once it has.
  const early = { roomId: "big", startTime: "08:00", mainPay: "99", supporting: [{ instructorId: "helper", pay: "99" }] };
  assert.deepEqual(locked(early), form);
  assert.deepEqual(patch(early), {});

  assert.deepEqual(patch({ roomId: "big", mainInstructorId: "new" }), { main_instructor_id: "new", instructor_pay_sgd: 40 });
  assert.deepEqual(patch({ mainInstructorId: "new", mainPay: "25" }), { main_instructor_id: "new", instructor_pay_sgd: 25 });
  assert.deepEqual(patch({ mainInstructorId: "new", mainPay: "" }), { main_instructor_id: "new", instructor_pay_sgd: null });
  assert.deepEqual(patch({ supporting: [{ instructorId: "helper", pay: "99" }, { instructorId: "second", pay: "20" }] }), {
    supporting_instructors: [{ instructor_id: "helper" }, { instructor_id: "second", pay_sgd: 20 }],
  });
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
