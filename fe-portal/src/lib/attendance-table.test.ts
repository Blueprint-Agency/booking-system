import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, type Api } from "./api";
import {
  blockedDetail,
  changeRefusal,
  changeStatus,
  choiceDetail,
  confirmCopy,
  fetchBookingHistory,
  filterTabs,
  heldByFilter,
  historyLine,
  historyTitle,
  methodLabel,
  rowMatches,
  sortRows,
  updatedByParts,
  updatedByText,
  type AttendanceRow,
  type BookingStatus,
  type StatusChange,
  type StatusChoice,
} from "./attendance-table";

const ZONE = "Asia/Singapore";
/** 1:30pm on 31 December at the studio. */
const CLASS_AT = "2026-12-31T05:30:00.000Z";

const choice = (to: BookingStatus, over: Partial<StatusChoice> = {}): StatusChoice => ({
  to,
  credit: "kept",
  credits: 1,
  frees_place: false,
  package_ended: false,
  confirm: true,
  ...over,
});
const change = (over: Partial<StatusChange> = {}): StatusChange => ({
  from: "booked",
  to: "attended",
  method: "qr",
  by: "staff",
  staff_name: "Mei",
  at: "2026-12-31T05:22:00.000Z",
  ...over,
});
const row = (name: string, status: BookingStatus, over: Partial<AttendanceRow> = {}): AttendanceRow => ({
  booking_id: name,
  client_id: name,
  name,
  visits: 0,
  code: `RT-${name}`,
  source: "direct",
  package: null,
  covered_by: null,
  status,
  choices: [],
  blocked: [],
  change: null,
  attended_at: null,
  cancellation: null,
  ...over,
});

test("CHK-80 each choice says what it does with the place and the credit", () => {
  assert.equal(choiceDetail(choice("no_show"), "credit"), "Credit stays used");
  assert.equal(choiceDetail(choice("late_cancel", { frees_place: true }), "credit"), "Frees the place, credit stays used");
  const returned = { credit: "returned", frees_place: true } as const;
  assert.equal(choiceDetail(choice("cancelled", returned), "credit"), "Frees the place, credit returned");
  assert.equal(choiceDetail(choice("cancelled", { ...returned, credits: 2 }), "credit"), "Frees the place, credits returned");
  assert.equal(
    choiceDetail(choice("cancelled", { ...returned, package_ended: true }), "credit"),
    "Frees the place, credit returned, but the package has ended",
  );
  assert.equal(choiceDetail(choice("no_show", { credit: "none", credits: 0 }), "credit"), "No credit was spent");
  assert.equal(choiceDetail(choice("no_show", { credits: 2 }), "session"), "Sessions stay used");
});

test("CHK-81 what can't be chosen yet says why", () => {
  const blocked = (reason: Parameters<typeof blockedDetail>[0]["reason"], at: string | null = null) =>
    blockedDetail({ to: "attended", reason, at }, ZONE, new Date("2026-12-31T04:00:00.000Z"));
  assert.equal(blocked("attendance_not_open", "2026-12-31T05:00:00.000Z"), "Opens at 1:00pm");
  assert.equal(blocked("attendance_not_open", "2027-01-03T05:00:00.000Z"), "Opens 3 Jan, 1:00pm");
  assert.match(blocked("package_ended", "2026-12-03T05:00:00.000Z"), /ended 3 Dec 2026\. Extend it first/);
  assert.match(blocked("package_refunded"), /refunded/);
  assert.match(blocked("no_package"), /no package is recorded/);
});

test("CHK-80 the question before a change names the member and the package, and what happens to the credit", () => {
  const pkg = { name: "20 Group Classes" } as AttendanceRow["package"];
  const ask = (status: BookingStatus, c: StatusChoice) => confirmCopy({ name: "Ada", status, package: pkg }, c, "credit");

  const noShow = ask("booked", choice("no_show"));
  assert.equal(noShow.title, "Mark Ada as a no-show?");
  assert.match(noShow.body, /credit stays used/);
  assert.match(noShow.body, /undo/);
  assert.match(ask("attended", choice("no_show")).body, /attended mark is taken back/);

  assert.match(ask("booked", choice("late_cancel", { frees_place: true })).body, /place is freed\. The credit from 20 Group Classes stays used/);
  const cancel = ask("booked", choice("cancelled", { credit: "returned", frees_place: true }));
  assert.equal(cancel.title, "Cancel Ada's booking?");
  assert.match(cancel.body, /1 credit goes back to 20 Group Classes\./);
  assert.match(ask("booked", choice("cancelled", { credit: "returned", package_ended: true })).body, /has ended, so it can't be used/);
  assert.match(ask("no_show", choice("cancelled", { credit: "returned", credits: 2 })).body, /^The no-show is taken back\. .*2 credits go back/);

  const back = ask("late_cancel", choice("cancelled", { credit: "returned" }));
  assert.equal(back.title, "Return Ada's credit?");
  assert.match(back.body, /place isn't taken again/);
  assert.equal(back.confirm, "Return credit");
  const nothing = ask("late_cancel", choice("cancelled", { credit: "none", credits: 0 }));
  assert.equal(nothing.title, "Change Ada to Cancelled?");
  assert.match(nothing.body, /nothing to return/);
});

test("CHK-84 Method and Updated by: who and when, the date only on another day than the class's", () => {
  assert.deepEqual(
    (["qr", "code", "manual", "client_app", "system"] as const).map(methodLabel),
    ["QR scan", "Booking code", "Manual", "Client app", "System"],
  );
  const by = (over: Partial<StatusChange> | null) => updatedByText(ZONE, over && change(over), CLASS_AT);
  assert.equal(by({}), "Mei, 1:22pm");
  assert.equal(by({ by: "client", staff_name: null, at: "2026-12-31T03:40:00.000Z" }), "Client, 11:40am");
  assert.equal(by({ by: "system", staff_name: null }), "System, 1:22pm");
  assert.equal(by({ at: "2027-01-02T02:00:00.000Z" }), "Mei, 2 Jan, 10:00am");
  // 11:30pm on the 30th at the studio: another day, though the 30th in UTC too.
  assert.equal(by({ at: "2026-12-30T15:30:00.000Z" }), "Mei, 30 Dec, 11:30pm");
  assert.equal(by(null), "–");
});

test("CHK-86 what nobody recorded is a dash, never a name", () => {
  const unknown = change({ method: null, by: null, staff_name: null, at: null });
  assert.equal(updatedByText(ZONE, unknown, CLASS_AT), "–");
  assert.equal(methodLabel(unknown.method), "–");
  assert.equal(historyLine(ZONE, unknown), "Not recorded");
  assert.equal(updatedByText(ZONE, change({ method: null, by: null, staff_name: null }), CLASS_AT), "1:22pm", "only when is known");
});

test("CHK-84 the history says from what to what, how, who and when", () => {
  const now = new Date("2026-12-31T09:00:00.000Z");
  assert.equal(historyTitle(change({ from: "attended", to: "no_show" })), "Attended to No-show");
  assert.equal(historyTitle(change({ from: null, to: "booked" })), "Booked");
  assert.equal(historyLine(ZONE, change(), now), "QR scan, Mei, 31 Dec, 1:22pm");
  assert.equal(
    historyLine(ZONE, change({ method: "client_app", by: "client", staff_name: null }), new Date("2027-02-01T00:00:00.000Z")),
    "Client app, Client, 31 Dec 2026, 1:22pm",
  );
});

test("CHK-87 by name or in attended order, late cancels last either way", () => {
  const rows = [
    row("Zed", "attended", { attended_at: "2026-12-31T05:20:00.000Z" }),
    row("Amy", "late_cancel"),
    row("Bob", "booked"),
    row("Cat", "attended", { attended_at: "2026-12-31T05:25:00.000Z" }),
    row("Dan", "no_show"),
    // Attended, and nothing recorded when.
    row("Eve", "attended"),
  ];
  const names = (sort: "name" | "attended") => sortRows(rows, sort).map((r) => r.name);
  assert.deepEqual(names("name"), ["Bob", "Cat", "Dan", "Eve", "Zed", "Amy"]);
  assert.deepEqual(names("attended"), ["Zed", "Cat", "Eve", "Bob", "Dan", "Amy"]);
  assert.equal(rows[0].name, "Zed", "the rows it was given are left as they were");
});

test("CHK-94 the totals are what the table can be narrowed to, and All counts every row", () => {
  const rows = [row("Amy", "booked"), row("Bob", "attended"), row("Cat", "late_cancel")];
  const totals = { booked: 1, attended: 1, no_show: 0, late_cancel: 1 };
  assert.deepEqual(
    filterTabs({ rows, totals }).map((t) => `${t.label} ${t.count}`),
    ["All 3", "Booked 1", "Attended 1", "No-show 0", "Late cancel 1"],
  );
});

test("CHK-94 a row that changes while a filter is on stays until the filter is pressed again", () => {
  const before = heldByFilter([row("Amy", "booked"), row("Bob", "booked"), row("Cat", "attended")], "booked", new Set());
  assert.deepEqual([...before], ["Amy", "Bob"]);
  // Amy is marked attended, and someone new is booked on.
  const now = [row("Amy", "attended"), row("Bob", "booked"), row("Cat", "attended"), row("Dan", "booked")];
  assert.deepEqual([...heldByFilter(now, "booked", before)], ["Amy", "Bob", "Dan"]);
  // Pressed again, it starts from nobody.
  assert.deepEqual([...heldByFilter(now, "booked", new Set())], ["Bob", "Dan"]);
  // Nothing new: the same set, so the page does not draw itself again.
  assert.equal(heldByFilter([row("Amy", "attended"), row("Bob", "booked")], "booked", before), before);
});

test("who changed it and when are told apart, so a long name can be cut and the time never is", () => {
  assert.deepEqual(updatedByParts(ZONE, change(), CLASS_AT), { who: "Mei", when: "1:22pm" });
  assert.deepEqual(updatedByParts(ZONE, change({ at: "2027-01-01T05:22:00.000Z" }), CLASS_AT), { who: "Mei", when: "1 Jan, 1:22pm" });
  assert.deepEqual(updatedByParts(ZONE, change({ by: null, staff_name: null }), CLASS_AT), { who: null, when: "1:22pm" });
  assert.deepEqual(updatedByParts(ZONE, null, CLASS_AT), { who: null, when: null });
});

test("the search finds part of a name or the booking code, ignoring case", () => {
  const r = { name: "Lew Ee Ling", code: "RT-3Q9YFT" };
  for (const q of ["", "  ", "ee li", "rt-3q9", " ling "]) assert.equal(rowMatches(r, q), true, q);
  assert.equal(rowMatches(r, "zou"), false);
});

test("CHK-80 a change is sent with what the page showed, to the portal it was made in", async () => {
  const calls: unknown[] = [];
  const api = {
    post: async (path: string, body?: unknown) => void calls.push([path, body]),
    get: async (path: string) => void calls.push([path]),
  } as unknown as Api;
  await changeStatus(api, "admin", { booking_id: "b1", status: "booked" }, "attended");
  await changeStatus(api, "instructor", { booking_id: "b2", status: "attended" }, "no_show");
  await fetchBookingHistory(api, "instructor", "b2");
  assert.deepEqual(calls, [
    ["/portal/admin/bookings/b1/status", { from: "booked", to: "attended" }],
    ["/portal/instructor/bookings/b2/status", { from: "attended", to: "no_show" }],
    ["/portal/instructor/bookings/b2/history"],
  ]);
});

test("a refused change shows the server's sentence, and its own words where the server sends none", () => {
  const refused = (body: object) => changeRefusal(new ApiError(409, body, "/x"));
  assert.equal(refused({ error: "status_changed", message: "Someone else changed this." }), "Someone else changed this.");
  assert.equal(refused({ error: "session_not_started" }), "This hasn't started yet. A no-show can be marked once it has.");
  assert.equal(refused({ error: "odd" }), "Couldn't save that (HTTP 409).");
  assert.equal(changeRefusal(new TypeError("fetch failed")), "Couldn't save that. Check the connection.");
});
