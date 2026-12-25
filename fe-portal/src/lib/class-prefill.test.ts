import test from "node:test";
import assert from "node:assert/strict";
import { afterClassCreated, classPrefillFromParams } from "./schedule";

const locations = [
  { id: "loc-harbour", archivedAt: null },
  { id: "loc-old", archivedAt: "2026-01-01T00:00:00Z" },
];
const classTypes = [
  { id: "ct-stretch", name: "Yoga Stretch" },
  { id: "ct-flow", name: "Flow" },
];
const read = (query: string) => classPrefillFromParams(new URLSearchParams(query), locations, classTypes);

test("CPS-144 the new-class form preselects a Location only when it is one of the studio's live ones, and a class type by name", () => {
  assert.deepEqual(read("location=loc-harbour&class_type=%20yoga%20STRETCH%20&from=classpass"), {
    locationId: "loc-harbour",
    classTypeId: "ct-stretch",
    fromClassPass: true,
  });
  // An archived or unknown Location, or a class name no active type has, leaves the field empty.
  assert.deepEqual(read("location=loc-old&class_type=Hot%20Yoga"), {
    locationId: null,
    classTypeId: null,
    fromClassPass: false,
  });
  assert.equal(read("location=elsewhere").locationId, null);
  assert.deepEqual(read(""), { locationId: null, classTypeId: null, fromClassPass: false });
  assert.equal(read("from=timetable").fromClassPass, false);
});

test("CPS-145 a class made from a ClassPass review item returns staff to the ClassPass bookings, saying its bookings were booked in", () => {
  assert.deepEqual(afterClassCreated(true), {
    href: "/admin/classpass?tab=bookings",
    toast: "Class created. Any ClassPass bookings for it have been booked in.",
  });
  assert.deepEqual(afterClassCreated(false), { href: "/admin/schedule", toast: null });
});
