import test from "node:test";
import assert from "node:assert/strict";
import { laterToday, openingMinute } from "./schedule-opening";

const SYDNEY = "Australia/Sydney";
const SINGAPORE = "Asia/Singapore";

const at = (h: number, m = 0) => h * 60 + m;
/** A session on Singapore's clock (UTC+8, no daylight saving). */
const session = (
  day: string,
  start: string,
  end: string,
  eventState: "scheduled" | "cancelled" = "scheduled",
) => ({ startsAt: `${day}T${start}:00+08:00`, endsAt: `${day}T${end}:00+08:00`, eventState });
const sgt = (day: string, time: string) => Date.parse(`${day}T${time}:00+08:00`);

// 2026-08-12 is a Wednesday.
const WED = "2026-08-12";
const week = { timezone: SINGAPORE, first: "2026-08-10", last: "2026-08-16", visibleMinutes: at(8) };
const wednesday = { ...week, first: WED, last: WED };

test("SCH-93 a grid showing today starts an hour before now, whatever else the range holds", () => {
  const now = sgt(WED, "18:20");
  assert.equal(openingMinute({ ...wednesday, now, sessions: [] }), at(17, 20));
  const sessions = [session("2026-08-10", "07:00", "08:00"), session(WED, "19:30", "20:30")];
  assert.equal(openingMinute({ ...week, now, sessions }), at(17, 20));
  assert.equal(openingMinute({ ...wednesday, now: sgt(WED, "00:20"), sessions: [] }), 0);
});

test("SCH-93 a session still running keeps its start on screen; one over, cancelled or on another day does not hold the grid back", () => {
  const now = sgt(WED, "11:30");
  const opens = (sessions: ReturnType<typeof session>[]) => openingMinute({ ...week, now, sessions });
  assert.equal(opens([session(WED, "10:00", "12:00")]), at(9, 45));
  assert.equal(opens([session(WED, "11:00", "12:00")]), at(10, 30));
  assert.equal(opens([session(WED, "09:00", "11:30")]), at(10, 30));
  assert.equal(opens([session(WED, "10:00", "12:00", "cancelled")]), at(10, 30));
  assert.equal(opens([session("2026-08-13", "10:00", "12:00")]), at(10, 30));
});

test("SCH-93 an all-day session does not push now off the bottom of a short box", () => {
  const now = sgt(WED, "16:30");
  const sessions = [session(WED, "09:00", "17:00")];
  assert.equal(openingMinute({ ...wednesday, now, sessions, visibleMinutes: at(5) }), at(12, 30));
  // A box too short for even the hour before now still gets that hour.
  assert.equal(openingMinute({ ...wednesday, now, sessions, visibleMinutes: 30 }), at(15, 30));
});

test("SCH-93 a range without today starts just before its earliest time of day, and an empty one is left where it is", () => {
  const now = sgt("2026-08-20", "18:00");
  const sessions = [
    session("2026-08-10", "18:30", "19:30"),
    session("2026-08-14", "09:15", "10:15"),
    session("2026-08-15", "12:00", "13:00"),
  ];
  assert.equal(openingMinute({ ...week, now, sessions }), at(9));
  assert.equal(openingMinute({ ...week, now, sessions: [] }), null);
});

test("SCH-93 today and now are the studio's, so the same instant opens Sydney's Wednesday by the clock and Singapore's by its sessions", () => {
  // 00:30 on Wednesday in Sydney is 22:30 on Tuesday in Singapore.
  const now = Date.parse("2026-08-11T14:30:00Z");
  const sessions = [session(WED, "19:00", "20:00")];
  assert.equal(openingMinute({ ...wednesday, timezone: SINGAPORE, now, sessions }), at(18, 45));
  assert.equal(openingMinute({ ...wednesday, timezone: SYDNEY, now, sessions }), 0);
});

test("SCH-94 today's sessions below the visible part are counted, with where to scroll for the first", () => {
  const now = sgt(WED, "12:00");
  const sessions = [
    session(WED, "11:30", "12:30"), // running
    session(WED, "14:00", "15:00"), // on screen
    session(WED, "18:30", "19:30"),
    session(WED, "20:00", "21:00"),
    session(WED, "19:00", "20:00", "cancelled"),
    session("2026-08-13", "19:00", "20:00"),
  ];
  const below = (bottomMinute: number) => laterToday({ timezone: SINGAPORE, now, sessions, bottomMinute });
  assert.deepEqual(below(at(17)), { count: 2, startAt: at(18, 15) });
  // Its first sliver showing is not yet in view; a quarter of an hour is.
  assert.deepEqual(below(at(18, 35)), { count: 2, startAt: at(18, 15) });
  assert.deepEqual(below(at(18, 45)), { count: 1, startAt: at(19, 45) });
  assert.equal(below(at(20, 15)), null);
});

test("SCH-94 a session starting minutes before midnight is in view once the grid is at its end", () => {
  const sessions = [session(WED, "23:50", "23:59")];
  const below = (bottomMinute: number) =>
    laterToday({ timezone: SINGAPORE, now: sgt(WED, "20:00"), sessions, bottomMinute });
  assert.equal(below(at(23, 40))?.count, 1);
  assert.equal(below(at(24)), null);
});
