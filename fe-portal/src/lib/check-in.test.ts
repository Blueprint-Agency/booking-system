import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import {
  checkInErrorMessage,
  createScanGate,
  deskHref,
  emptyRosterLine,
  notMarkedCount,
  nowLineIndex,
  parseDeskParams,
  pickActiveSession,
  rosterCounts,
  rosterFilterMatches,
  rosterRowMatches,
  notMarkedTitle,
  scanDetail,
  sessionPhase,
  type CheckInSession,
  type ScanResult,
} from "./check-in";

const at = (hhmm: string) => new Date(`2026-09-22T${hhmm}:00Z`);

function session(id: string, start: string, end: string, opensBefore = 30): CheckInSession {
  const startsAt = at(start);
  return {
    kind: "class",
    id,
    name: `Class ${id}`,
    starts_at: startsAt.toISOString(),
    ends_at: at(end).toISOString(),
    check_in_opens_at: new Date(startsAt.getTime() - opensBefore * 60_000).toISOString(),
    location: null,
    room: null,
    instructor: null,
    roster: [],
  };
}

const morning = session("a", "07:00", "08:00");
const noon = session("b", "12:00", "13:00");
const evening = session("c", "18:00", "19:00");
const day = [evening, morning, noon];

test("the desk opens on the session running now", () => {
  assert.equal(pickActiveSession(day, at("12:20")), "class:b");
});

test("between sessions, it opens on the next to start", () => {
  assert.equal(pickActiveSession(day, at("09:00")), "class:b");
  assert.equal(pickActiveSession(day, at("06:00")), "class:a");
});

test("after the last session, it opens on the last of the day", () => {
  assert.equal(pickActiveSession(day, at("21:00")), "class:c");
});

test("two sessions running at once: the later-starting one, whose members are still arriving", () => {
  const overlap = session("d", "12:30", "13:30");
  assert.equal(pickActiveSession([noon, overlap], at("12:40")), "class:d");
});

test("no sessions, nothing selected", () => {
  assert.equal(pickActiveSession([], at("12:00")), null);
});

test("a session's phase follows the Check-in Window the server sent", () => {
  assert.equal(sessionPhase(noon, at("11:00")), "not_open");
  assert.equal(sessionPhase(noon, at("11:30")), "open");
  assert.equal(sessionPhase(noon, at("12:00")), "ongoing");
  assert.equal(sessionPhase(noon, at("13:00")), "ended");
});

test("a refusal shows the server's own sentence", () => {
  const err = new ApiError(422, {
    error: "check_in_not_open",
    message: "Check-in for Class b opens at 11:30.",
  });
  assert.equal(checkInErrorMessage(err, "Couldn't check in"), "Check-in for Class b opens at 11:30.");
});

test("a refusal with no sentence falls back, naming the status", () => {
  assert.equal(
    checkInErrorMessage(new ApiError(500, null), "Couldn't check in"),
    "Couldn't check in (HTTP 500).",
  );
  assert.match(checkInErrorMessage(new TypeError("fetch failed"), "Couldn't check in"), /connection/);
});

test("the camera's scan gate submits a QR once while it is held in view", () => {
  const gate = createScanGate(3000);
  assert.equal(gate.admit("tok-1", 0), true);
  assert.equal(gate.admit("tok-1", 200), false);
  // Still in view: every sighting extends the quiet.
  assert.equal(gate.admit("tok-1", 3100), false);
  // Out of view long enough — a deliberate re-scan goes through.
  assert.equal(gate.admit("tok-1", 6200), true);
});

test("a different member's QR goes straight through", () => {
  const gate = createScanGate(3000);
  assert.equal(gate.admit("tok-1", 0), true);
  assert.equal(gate.admit("tok-2", 100), true);
  assert.equal(gate.admit("tok-1", 200), true);
});

test("reset lets the same QR through at once", () => {
  const gate = createScanGate(3000);
  assert.equal(gate.admit("tok-1", 0), true);
  gate.reset();
  assert.equal(gate.admit("tok-1", 10), true);
});

test("nowLineIndex: the line falls after the sessions that have started", () => {
  const day = [session("a", "07:00", "08:00"), session("b", "09:00", "10:00"), session("c", "12:00", "13:00")];
  assert.equal(nowLineIndex(day, at("06:00")), 0);
  assert.equal(nowLineIndex(day, at("07:30")), 1);
  assert.equal(nowLineIndex(day, at("09:00")), 2);
  assert.equal(nowLineIndex(day, at("20:00")), 3);
  assert.equal(nowLineIndex([], at("09:00")), 0);
});

test("rosterRowMatches: part of the name or the booking code, ignoring case", () => {
  const row = { name: "Lew Ee Ling", code: "RT-3Q9YFT" };
  assert.equal(rosterRowMatches(row, ""), true);
  assert.equal(rosterRowMatches(row, "  "), true);
  assert.equal(rosterRowMatches(row, "ee li"), true);
  assert.equal(rosterRowMatches(row, "rt-3q9"), true);
  assert.equal(rosterRowMatches(row, " ling "), true);
  assert.equal(rosterRowMatches(row, "zou"), false);
});

const STATES = ["pending", "attended", "no_show", "pending", "attended", "pending"] as const;
const mixed = STATES.map((check_in_state) => ({ check_in_state }));

test("CHK-46 the roster's filters split everyone into attended and not attended, a no-show being not attended", () => {
  assert.deepEqual(rosterCounts(mixed), { all: 6, out: 4, in: 2 });
  for (const filter of ["all", "out", "in"] as const) {
    assert.equal(mixed.filter((r) => rosterFilterMatches(r, filter)).length, rosterCounts(mixed)[filter]);
  }
  assert.equal(rosterFilterMatches({ check_in_state: "no_show" }, "out"), true);
  assert.deepEqual(rosterCounts([]), { all: 0, out: 0, in: 0 });
});

test("CHK-46 an emptied list says why it is empty", () => {
  assert.equal(emptyRosterLine("out", ""), "Everyone is marked attended.");
  assert.equal(emptyRosterLine("in", "  "), "No one is marked attended yet.");
  assert.equal(emptyRosterLine("all", " ana "), "No one here matches “ana”.");
  assert.equal(emptyRosterLine("out", "ana"), "No one under Not attended matches “ana”.");
});

test("CHK-47 a started class counts who was never marked, and a no-show is a mark", () => {
  const s = { ...noon, roster: mixed as unknown as CheckInSession["roster"] };
  assert.equal(notMarkedCount(s, at("11:59")), 0);
  assert.equal(notMarkedCount(s, at("12:00")), 3);
  assert.equal(notMarkedCount(s, at("21:00")), 3);
  assert.equal(notMarkedCount(noon, at("12:30")), 0);
});

test("parseDeskParams: reads ?date= and ?session= from a link, and drops what isn't one", () => {
  const id = "0b1c2d3e-0000-4000-8000-000000000001";
  assert.deepEqual(parseDeskParams(`?date=2026-10-24&session=class:${id}`), {
    date: "2026-10-24",
    session: `class:${id}`,
  });
  assert.deepEqual(parseDeskParams(new URLSearchParams(`date=2026-10-24&session=pt:${id}`)), {
    date: "2026-10-24",
    session: `pt:${id}`,
  });
  assert.deepEqual(parseDeskParams(""), { date: null, session: null });
  assert.deepEqual(parseDeskParams("?date=2026-02-31"), { date: null, session: null });
  assert.deepEqual(parseDeskParams("?date=yesterday&session=workshop:1"), { date: null, session: null });
  assert.deepEqual(parseDeskParams("?session=class:"), { date: null, session: null });
  // A session without a date is still a link to today's desk.
  assert.deepEqual(parseDeskParams(`?session=class:${id}`), { date: null, session: `class:${id}` });
});

test("deskHref: today's desk has no query, another day's names the day and the session", () => {
  assert.equal(deskHref("/admin/check-in", {}), "/admin/check-in");
  assert.equal(
    deskHref("/admin/check-in", { date: "2026-10-24", session: "pt:abc" }),
    "/admin/check-in?date=2026-10-24&session=pt:abc",
  );
  assert.equal(
    deskHref("/admin/check-in", { date: "2026-10-24", session: "pt:abc", location: "loc" }),
    "/admin/check-in?date=2026-10-24&session=pt:abc&location=loc",
  );
});

const scanned = (over: Partial<ScanResult> = {}): ScanResult => ({
  outcome: "checked_in",
  message: "Alex Morgan is marked attended for Vinyasa.",
  booking_id: "b1",
  method: "qr",
  member: { id: "m1", name: "Alex Morgan" },
  session: {
    kind: "class",
    id: "c1",
    name: "Vinyasa",
    starts_at: "2026-12-31T05:30:00.000Z",
    location: { id: "l1", name: "Downtown" },
  },
  package: {
    name: "Unlimited 3",
    kind: "unlimited",
    remaining: null,
    expires_at: "2027-01-24T04:00:00.000Z",
    standing: "running",
    voided: false,
    ends_soon: false,
    running_low: false,
  },
  ...over,
});

test("CHK-73 a mark's banner names the session, the package that paid and when it ends", () => {
  const line = (res: ScanResult, showLocation = false) => scanDetail("Asia/Singapore", res, { showLocation });
  assert.equal(line(scanned()), "Vinyasa, 1:30pm. Unlimited 3, expires 24 Jan 2027");
  // More than one Location: the code may have found a session at another.
  assert.equal(line(scanned(), true), "Vinyasa, 1:30pm, Downtown. Unlimited 3, expires 24 Jan 2027");
  // ClassPass paid, or an older server: the session alone.
  assert.equal(line(scanned({ package: null })), "Vinyasa, 1:30pm");
  assert.equal(line(scanned({ package: undefined })), "Vinyasa, 1:30pm");
  // A Dormant package has no end date yet.
  assert.equal(line(scanned({ package: { ...scanned().package!, expires_at: null } })), "Vinyasa, 1:30pm. Unlimited 3");
});

test("CHK-74 a refused scan is headed by name when the server said whose it was, and by none otherwise", () => {
  const refused = (body: unknown) => notMarkedTitle(new ApiError(422, body));
  assert.equal(refused({ error: "check_in_not_open", member: { name: "Alex Morgan" } }), "Alex Morgan was not marked");
  assert.equal(refused({ error: "booking_not_found" }), "Not marked attended");
  assert.equal(refused({ error: "not_your_session", member: { name: "" } }), "Not marked attended");
  assert.equal(notMarkedTitle(new TypeError("fetch failed")), "Not marked attended");
});
