import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import {
  checkInErrorMessage,
  createScanGate,
  deskHref,
  expectedCount,
  isScanView,
  notMarkedCount,
  parseDeskParams,
  pickActiveSession,
  notMarkedTitle,
  scanDetail,
  sessionCardLine,
  sessionCardPlace,
  sessionPhase,
  sessionPlace,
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
    attendance: { totals: { booked: 0, attended: 0, no_show: 0, late_cancel: 0 }, rows: [], cancelled: [] },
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

test("CHK-93 a class card says when attendance opens, how many have come, then who is left to mark", () => {
  const withTotals = (totals: CheckInSession["attendance"]["totals"]) => ({
    ...noon,
    attendance: { ...noon.attendance, totals },
  });
  const s = withTotals({ booked: 3, attended: 2, no_show: 1, late_cancel: 4 });
  const line = (x: CheckInSession, time: string) => sessionCardLine("UTC", x, at(time));
  assert.deepEqual(line(s, "10:00"), { text: "Opens 11:30am, 6 booked", todo: false });
  assert.deepEqual(line(s, "11:30"), { text: "2 of 6 attended", todo: false });
  assert.deepEqual(line(s, "12:00"), { text: "3 not marked", todo: true });
  assert.deepEqual(line(s, "21:00"), { text: "3 not marked", todo: true });
  const done = withTotals({ booked: 0, attended: 5, no_show: 1, late_cancel: 0 });
  assert.deepEqual(line(done, "12:30"), { text: "All marked", todo: false });
  // Nobody holds a place: a late cancel gave theirs up.
  const empty = withTotals({ booked: 0, attended: 0, no_show: 0, late_cancel: 1 });
  assert.deepEqual(line(empty, "10:00"), { text: "Opens 11:30am, no bookings", todo: false });
  assert.deepEqual(line(empty, "12:30"), { text: "No bookings", todo: false });
});

test("CHK-93 a card names its teacher beside another at the same time, and its location on a day of several", () => {
  const taught = (id: string, from: string, to: string, teacher: string, location: string): CheckInSession => ({
    ...session(id, from, to),
    instructor: { id: teacher, name: teacher },
    location: { id: location, name: location },
  });
  const a = taught("a", "09:00", "10:00", "Mei", "North");
  const b = taught("b", "09:30", "10:30", "Arun", "North");
  const c = taught("c", "10:30", "11:30", "Arun", "North");
  assert.equal(sessionCardPlace(a, [a, b, c]), "Mei");
  assert.equal(sessionCardPlace(b, [a, b, c]), "Arun");
  // Straight after is not at the same time.
  assert.equal(sessionCardPlace(c, [a, b, c]), null);
  const south = taught("d", "10:30", "11:30", "Lee", "South");
  assert.equal(sessionCardPlace(a, [a, south]), "North");
  assert.equal(sessionCardPlace(c, [c, south]), "Arun, North");
});

test("a session's place is its room, with the location where the studio has several or no room is set", () => {
  const s = { room: { name: "Studio 1" }, location: { name: "North" } };
  assert.equal(sessionPlace(s, { manyLocations: false }), "Studio 1");
  assert.equal(sessionPlace(s, { manyLocations: true }), "Studio 1, North");
  assert.equal(sessionPlace({ ...s, room: null }, { manyLocations: false }), "North");
  assert.equal(sessionPlace({ room: null, location: null }, { manyLocations: true }), null);
});

test("only view=scan opens the scan screen; every older link opens the list", () => {
  assert.equal(isScanView("?view=scan"), true);
  assert.equal(isScanView("?date=2026-10-24&session=pt:abc&view=scan"), true);
  for (const link of ["", "?date=2026-10-24&session=class:abc", "?view=rosters"]) assert.equal(isScanView(link), false, link);
  assert.equal(
    deskHref("/admin/check-in", { date: "2026-10-24", session: "pt:abc", scan: true, location: "loc" }),
    "/admin/check-in?date=2026-10-24&session=pt:abc&view=scan&location=loc",
  );
  assert.equal(deskHref("/admin/check-in", { scan: true }), "/admin/check-in?view=scan");
});

test("CHK-47 a started class counts who was never marked, and a no-show is a mark", () => {
  const totals = { booked: 3, attended: 2, no_show: 1, late_cancel: 4 };
  const s = { ...noon, attendance: { ...noon.attendance, totals } };
  assert.equal(notMarkedCount(s, at("11:59")), 0);
  assert.equal(notMarkedCount(s, at("12:00")), 3);
  assert.equal(notMarkedCount(s, at("21:00")), 3);
  assert.equal(notMarkedCount(noon, at("12:30")), 0);
  assert.equal(expectedCount(s), 6, "of everyone who still holds a place: a late cancel gave theirs up");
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
