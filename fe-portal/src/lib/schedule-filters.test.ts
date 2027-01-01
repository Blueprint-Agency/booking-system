import test from "node:test";
import assert from "node:assert";
import { activeFilterCount } from "./schedule-filters";

const NONE = { type: "all", instructorId: "all", entityId: undefined };

test("ADM-27 the Filters button counts each filter that is narrowing the timetable, and none that is on All", () => {
  assert.strictEqual(activeFilterCount(NONE), 0);
  assert.strictEqual(activeFilterCount({ ...NONE, locationId: "all" }), 0);
  assert.strictEqual(activeFilterCount({ ...NONE, type: "pt" }), 1);
  assert.strictEqual(activeFilterCount({ ...NONE, instructorId: "i1" }), 1);
  assert.strictEqual(activeFilterCount({ ...NONE, locationId: "l1" }), 1);
  assert.strictEqual(activeFilterCount({ ...NONE, entityId: "e1" }), 1);
  assert.strictEqual(activeFilterCount({ type: "class", instructorId: "i1", locationId: "l1", entityId: "e1" }), 4);
});

test("ADM-27 on an Instructor's own schedule a pick left from the studio's is not counted", () => {
  const picks = { type: "class", instructorId: "i1", locationId: "l1", entityId: "e1" };
  assert.strictEqual(activeFilterCount(picks, false), 2);
  assert.strictEqual(activeFilterCount(picks, true), 4);
});
