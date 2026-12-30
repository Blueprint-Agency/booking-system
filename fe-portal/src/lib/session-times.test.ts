import test from "node:test";
import assert from "node:assert/strict";
import { classPatch, classDraft, type EditableClass } from "./class-draft";
import { manualSessionBody } from "./pt-manual";
import { changedTimes } from "./schedule";
import { END_BEFORE_START, seriesTimesProblem, sessionTimes } from "./session-times";
import { dayToApi } from "./workshop-form";

const SG = "Asia/Singapore";
const at = (startTime: string, endTime: string, date = "2026-12-31") => ({ date, startTime, endTime });
const iso = (t: { startsAt: Date; endsAt: Date } | null) => t && [t.startsAt.toISOString(), t.endsAt.toISOString()];

test("SCH-100 a session ending at midnight ends on the next day, whenever it starts", () => {
  assert.deepEqual(iso(sessionTimes(SG, at("23:00", "00:00"))), ["2026-12-31T15:00:00.000Z", "2026-12-31T16:00:00.000Z"]);
  assert.deepEqual(iso(sessionTimes(SG, at("09:00", "00:00"))), ["2026-12-31T01:00:00.000Z", "2026-12-31T16:00:00.000Z"]);
  assert.deepEqual(iso(sessionTimes(SG, at("19:00", "20:00"))), ["2026-12-31T11:00:00.000Z", "2026-12-31T12:00:00.000Z"]);
});

test("SCH-100 an end past midnight is the next day for a session of up to six hours; anything longer is a mistyped end", () => {
  assert.deepEqual(iso(sessionTimes(SG, at("23:30", "00:30"))), ["2026-12-31T15:30:00.000Z", "2026-12-31T16:30:00.000Z"]);
  assert.ok(sessionTimes(SG, at("20:00", "02:00")));
  for (const [start, end] of [["20:00", "02:01"], ["19:00", "18:00"], ["19:00", "08:00"], ["12:00", "01:00"], ["19:00", "19:00"], ["00:00", "00:00"]]) {
    assert.equal(sessionTimes(SG, at(start!, end!)), null, `${start} to ${end}`);
  }
});

test("SCH-100 an edit of a class ending at midnight sends only what changed, and its end stays the next day", () => {
  const stored = { starts_at: "2026-12-31T15:00:00.000Z", ends_at: "2026-12-31T16:00:00.000Z" };
  assert.deepEqual(changedTimes(SG, stored, at("23:00", "00:00")), {});
  assert.deepEqual(changedTimes(SG, stored, at("22:00", "00:00")), { starts_at: "2026-12-31T14:00:00.000Z" });
  assert.deepEqual(changedTimes(SG, stored, at("23:00", "00:00", "2027-01-02")), {
    starts_at: "2027-01-02T15:00:00.000Z",
    ends_at: "2027-01-02T16:00:00.000Z",
  });
  // Moved to start after midnight, the same end is the start's own day.
  assert.deepEqual(changedTimes(SG, { ...stored, ends_at: "2026-12-31T17:00:00.000Z" }, at("00:15", "01:00")), {
    starts_at: "2026-12-30T16:15:00.000Z",
    ends_at: "2026-12-30T17:00:00.000Z",
  });

  const cls: EditableClass = {
    ...stored,
    class_type: null,
    main_instructor_id: "i",
    instructor_pay_sgd: null,
    supporting_instructors: [],
    location: null,
    room: null,
    capacity_online: 5,
    capacity_waitlist: 0,
    capacity_buffer: 0,
    package_rule: { mode: "all", packages: [] },
  };
  const draft = classDraft(SG, cls);
  assert.deepEqual(classPatch(SG, { ...draft, capacity: { ...draft.capacity, onlineBooking: 6 } }, cls), { capacity_online: 6 });
});

test("SCH-100 a session stored longer than the form would take overnight can still be edited and moved", () => {
  const stored = { starts_at: "2026-12-31T13:00:00.000Z", ends_at: "2026-12-31T21:00:00.000Z" }; // 21:00 to 05:00
  assert.deepEqual(iso(sessionTimes(SG, at("21:00", "05:00"), stored)), [stored.starts_at, stored.ends_at]);
  assert.deepEqual(changedTimes(SG, stored, at("21:00", "05:00", "2027-01-01")), {
    starts_at: "2027-01-01T13:00:00.000Z",
    ends_at: "2027-01-01T21:00:00.000Z",
  });
  assert.equal(sessionTimes(SG, at("21:00", "04:00"), stored), null);
});

test("SCH-100 a private session and a workshop day end at midnight too", () => {
  assert.deepEqual(dayToApi(SG, at("23:00", "00:00")), {
    starts_at: "2026-12-31T15:00:00.000Z",
    ends_at: "2026-12-31T16:00:00.000Z",
  });
  const manual = (startTime: string, endTime: string) =>
    manualSessionBody(
      {
        sessionType: "1on1",
        instructorId: "i",
        locationId: "l",
        roomId: "r",
        ...at(startTime, endTime),
        pay: "",
        timezone: SG,
      },
      [],
      "admin",
    );
  // Past the times, to the next thing missing.
  assert.equal(manual("23:00", "00:00"), "Add at least one member.");
  assert.equal(manual("19:00", "18:00"), END_BEFORE_START);
});

test("SCH-101 a weekly class may end at midnight, and no later", () => {
  assert.equal(seriesTimesProblem("23:00", "00:00"), null);
  assert.equal(seriesTimesProblem("19:00", "20:00"), null);
  assert.equal(seriesTimesProblem("23:00", "00:30"), "A weekly class can end at midnight at the latest.");
  for (const [start, end] of [["19:00", "18:00"], ["19:00", "19:00"], ["00:00", "00:00"]]) {
    assert.equal(seriesTimesProblem(start!, end!), END_BEFORE_START, `${start} to ${end}`);
  }
});
