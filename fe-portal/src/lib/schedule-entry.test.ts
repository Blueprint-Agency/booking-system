import test from "node:test";
import assert from "node:assert/strict";
import { scheduleEntryFromApi, toMarkTag, type ApiScheduleEntry, type ScheduleKind } from "./schedule-entry";

const entry = (kind: ScheduleKind, over: Partial<ApiScheduleEntry> = {}) =>
  scheduleEntryFromApi({
    kind,
    id: "e1",
    workshop_id: null,
    label: "Vinyasa",
    subtitle: null,
    class_type_id: null,
    main_instructor_id: null,
    supporting_instructor_ids: [],
    instructor_ids: [],
    location_id: null,
    room_id: null,
    starts_at: "2027-01-01T05:30:00.000Z",
    ends_at: "2027-01-01T06:30:00.000Z",
    capacity: 20,
    booked_count: 9,
    event_state: "ongoing",
    day_index: null,
    day_count: null,
    ...over,
  });

test("CHK-47 a timetable entry says how many are left to mark, and nothing when everyone is, before it starts, or where it can't be marked", () => {
  assert.equal(toMarkTag(entry("class", { to_mark: 5 })), "5 to mark");
  assert.equal(toMarkTag(entry("pt", { to_mark: 1 })), "1 to mark");
  assert.equal(toMarkTag(entry("class", { to_mark: 0 })), null);
  assert.equal(toMarkTag(entry("class", { to_mark: null })), null);
  // A server from before the field.
  assert.equal(toMarkTag(entry("class")), null);
  assert.equal(toMarkTag(entry("workshop", { to_mark: null })), null);
  assert.equal(toMarkTag(entry("corporate", { to_mark: null })), null);
});
