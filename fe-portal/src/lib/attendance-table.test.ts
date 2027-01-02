import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, type Api } from "./api";
import {
  askAgain,
  blockedDetail,
  changeRefusal,
  changeStatus,
  choiceDetail,
  confirmCopy,
  confirmInRed,
  filterPills,
  keepOrder,
  methodLabel,
  pageOf,
  rowMatches,
  rowsUnder,
  seenAtOnce,
  sortRows,
  statusMenuOptions,
  updatedByParts,
  updatedByText,
  type AttendanceFilter,
  type AttendanceRow,
  type AttendanceTable,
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

test("CHK-80 each choice says what it does with the credit", () => {
  assert.equal(choiceDetail(choice("no_show"), "credit"), "Credit used");
  assert.equal(choiceDetail(choice("late_cancel", { frees_place: true }), "credit"), "Credit used");
  const returned = { credit: "returned", frees_place: true } as const;
  assert.equal(choiceDetail(choice("cancelled", returned), "credit"), "Credit returned");
  assert.equal(choiceDetail(choice("cancelled", { ...returned, credits: 2 }), "credit"), "2 credits returned");
  assert.equal(
    choiceDetail(choice("cancelled", { ...returned, package_ended: true }), "credit"),
    "Credit returned, but the package has ended",
  );
  assert.equal(choiceDetail(choice("no_show", { credit: "none", credits: 0 }), "credit"), "No credit spent");
  assert.equal(choiceDetail(choice("no_show"), "session"), "Session used");
  assert.equal(choiceDetail(choice("no_show", { credits: 2 }), "session"), "2 sessions used");
  // Coming, and taking a mark back, move nothing.
  assert.equal(choiceDetail(choice("attended"), "credit"), undefined);
  assert.equal(choiceDetail(choice("booked"), "credit"), undefined);
});

test("CHK-80 the menu lists the status it is now among the choices, and is empty where there is none", () => {
  const menu = (r: AttendanceRow) => statusMenuOptions(r, "credit", ZONE).map((o) => [o.label, o.detail, o.disabled ?? false]);
  assert.deepEqual(menu(row("Ada", "booked", { choices: [choice("no_show"), choice("attended")] })), [
    ["Booked", undefined, false],
    ["Attended", undefined, false],
    ["No-show", "Credit used", false],
  ]);
  assert.deepEqual(menu(row("Ada", "attended", { choices: [choice("booked"), choice("no_show")] })).map(([label]) => label), ["Booked", "Attended", "No-show"]);
  const notOpen = menu(row("Ada", "booked", { blocked: [{ to: "attended", reason: "attendance_not_open", at: null }] }));
  assert.deepEqual(notOpen, [["Booked", undefined, false], ["Attended", "Attendance is not open yet", true]]);
  assert.deepEqual(menu(row("Ada", "cancelled")), []);
});

const broughtBack = (to: BookingStatus, over: Partial<StatusChoice> = {}) => choice(to, { credit: "taken", takes_place: true, ...over });

test("CHK-108 the menu lists all five from a cancelled booking, each with what it does to the credit, and never one that can't be chosen", () => {
  const options = [broughtBack("booked"), broughtBack("attended"), broughtBack("no_show"), choice("late_cancel", { credit: "taken" })];
  // An older portal's choices beside them are not read.
  const menu = statusMenuOptions(row("Ada", "cancelled", { options, choices: [] }), "credit", ZONE);
  assert.deepEqual(menu.map((o) => [o.label, o.detail]), [
    ["Booked", "Credit taken again"],
    ["Attended", "Credit taken again"],
    ["No-show", "Credit taken again"],
    ["Late cancel", "Credit taken again"],
    ["Cancelled", undefined],
  ]);
  assert.ok(menu.every((o) => !o.disabled));
  const detail = (over: Partial<StatusChoice>, to: BookingStatus = "booked") => choiceDetail(broughtBack(to, over), "credit");
  assert.equal(detail({ credits: 2 }), "2 credits taken again");
  assert.equal(detail({ credit: "kept" }), "Credit used");
  assert.equal(detail({ credit: "none", credits: 0 }), "No credit spent");
  assert.equal(detail({ credit: "none", credits: 0, no_credit: "package_ended" }), "No credit taken: the package has ended");
  assert.equal(detail({ credit: "none", credits: 0, no_credit: "package_empty" }), "No credit taken: the package has too few left");
  assert.equal(detail({ member_blocked: true }), "Member is blocked");
  assert.equal(detail({ credit: "none", no_credit: "package_refunded", takes_place: false }, "cancelled"), "No credit returned: the package was refunded");
  assert.equal(detail({ other_booking: { booking_id: "b2", code: "RT-2", status: "booked" } }), "Already on this class");
});

test("CXL-118 the question before a booking is brought back: who cancelled it, the place, the credit or why none is taken", () => {
  const pkg = { name: "20 Group Classes" } as AttendanceRow["package"];
  type As = { by?: "member" | "staff" | "automatic"; role?: "admin" | "instructor"; status?: BookingStatus; started?: boolean };
  const ask = (c: StatusChoice, { by = "staff", status = "cancelled", ...as }: As = {}) =>
    confirmCopy({ name: "Ada", status, package: pkg, cancellation: { cancelled_by: by } }, c, "credit", as);

  assert.deepEqual(ask(broughtBack("booked")), {
    title: "Put Ada back on this class?",
    body: "Takes 1 credit from 20 Group Classes. They get a place again.",
    keep: "Not now",
    confirm: "Put back",
  });
  const over = (c: StatusChoice, as: As = {}) => ask(c, { ...as, started: true }).body;
  assert.equal(over(broughtBack("attended")), "Takes 1 credit from 20 Group Classes.", "a place on a class that has started is nobody's news");
  assert.equal(over(broughtBack("attended"), { by: "member" }), "They cancelled it themselves. Takes 1 credit from 20 Group Classes.");
  assert.match(over(broughtBack("attended"), { by: "automatic" }), /^It was cancelled automatically\. /);
  assert.equal(
    ask(broughtBack("no_show", { credits: 2, early: true })).body,
    "This class hasn't started yet. Takes 2 credits from 20 Group Classes. They get a place again.",
  );
  assert.equal(over(broughtBack("booked", { credit: "kept" }), { status: "late_cancel" }), "The credit stays used.");
  const without = (no_credit: StatusChoice["no_credit"]) => over(broughtBack("booked", { credit: "none", credits: 0, no_credit }));
  assert.equal(without("package_ended"), "No credit is taken. 20 Group Classes has ended.");
  assert.equal(without("package_empty"), "No credit is taken. 20 Group Classes has too few left.");
  assert.equal(without("package_refunded"), "No credit is taken. 20 Group Classes was refunded.");
  assert.equal(without("package_on_hold"), "No credit is taken. 20 Group Classes is on hold.");
  assert.equal(without("no_package"), "No credit is taken. No package is recorded.");
  assert.equal(without(null), "No credit is taken.");
  assert.match(over(broughtBack("booked", { starts_package: true })), /This starts 20 Group Classes\.$/);

  const late = ask(choice("late_cancel", { credit: "taken" }));
  assert.equal(late.title, "Mark Ada as a late cancel?");
  assert.equal(late.body, "Takes 1 credit from 20 Group Classes.");

  // A full class: an Admin is told and may go on, an Instructor is sent to one.
  const full = broughtBack("booked", { full: true });
  assert.equal(ask(full).body, "The class is full. This adds one more person. Takes 1 credit from 20 Group Classes.");
  assert.equal(ask(full).confirm, "Put back");
  assert.match(ask(full, { role: "instructor" }).body, /Ask an admin/);
  assert.equal(ask(full, { role: "instructor" }).confirm, null);

  const blocked = ask(broughtBack("booked", { member_blocked: true, full: true }));
  assert.deepEqual([blocked.title, blocked.body, blocked.confirm], ["Ada is blocked", "Unblock them first.", null]);

  // Booked again since: pointed at, and never a second.
  const twice = ask(broughtBack("booked", { full: true, other_booking: { booking_id: "b2", code: "RT-2", status: "attended" } }));
  assert.equal(twice.title, "Ada is already on this class");
  assert.match(twice.body, /RT-2, is marked Attended\./);
  assert.equal(twice.confirm, null);
});

test("CHK-81 the question before an early Attended or No-show says the class hasn't started", () => {
  const ask = (c: StatusChoice, unit: "credit" | "session" = "credit") => confirmCopy({ name: "Ada", status: "booked", package: null }, c, unit);
  assert.deepEqual(ask(choice("attended", { early: true })), {
    title: "Mark Ada as attended?",
    body: "This class hasn't started yet. You can change it back.",
    keep: "Not now",
    confirm: "Mark as attended",
  });
  assert.equal(
    ask(choice("no_show", { early: true }), "session").body,
    "This session hasn't started yet. The session stays used. You can change it back.",
  );
});

test("CHK-111 the No-show button is red, but for putting right what was recorded of a class that has started", () => {
  const red = (started: boolean) =>
    (["booked", "attended", "late_cancel", "cancelled"] as const).filter((from) => confirmInRed(from, "no_show", started));
  assert.deepEqual(red(false), ["booked", "attended", "late_cancel", "cancelled"]);
  assert.deepEqual(red(true), ["booked"]);
  assert.equal(confirmInRed("booked", "cancelled", true), true);
  assert.equal(confirmInRed("late_cancel", "cancelled", true), false, "returning a credit");
  assert.equal(confirmInRed("cancelled", "booked", false), false);
});

test("CXL-118 a refused change is asked again as the class is now, and as it was where it can't be made any more", () => {
  const pending = { row: row("Ada", "cancelled", { options: [broughtBack("booked")] }), choice: broughtBack("booked") };
  const filled = row("Ada", "cancelled", { options: [broughtBack("booked", { full: true })] });
  assert.equal(askAgain(pending, filled).choice.full, true);
  assert.equal(askAgain(pending, row("Ada", "booked")), pending);
  assert.equal(askAgain(pending, undefined), pending);
});

test("CHK-81 what an older backend says can't be chosen yet says why", () => {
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
  const ask = (status: BookingStatus, c: StatusChoice, started = false) =>
    confirmCopy({ name: "Ada", status, package: pkg }, c, "credit", { started });

  const noShow = ask("booked", choice("no_show"), true);
  assert.equal(noShow.title, "Mark Ada as a no-show?");
  assert.equal(noShow.body, "The credit stays used. You can change it back.");
  assert.equal(ask("attended", choice("no_show"), true).body, noShow.body);

  const late = choice("late_cancel", { frees_place: true });
  assert.equal(ask("booked", late).body, "Their place is freed. The credit stays used.");
  assert.equal(ask("booked", late, true).body, "The credit stays used.", "no place to free once it has started");
  const cancelled = choice("cancelled", { credit: "returned", frees_place: true });
  const cancel = ask("booked", cancelled);
  assert.equal(cancel.title, "Cancel Ada's booking?");
  assert.equal(cancel.body, "Their place is freed. 1 credit goes back to 20 Group Classes.");
  assert.equal(ask("booked", cancelled, true).body, "1 credit goes back to 20 Group Classes.");
  assert.match(ask("booked", choice("cancelled", { credit: "returned", package_ended: true })).body, /has ended, so it can't be used/);
  assert.match(ask("no_show", choice("cancelled", { credit: "returned", credits: 2 })).body, /^The no-show is taken back\. .*2 credits go back/);

  const back = ask("late_cancel", choice("cancelled", { credit: "returned" }));
  assert.equal(back.title, "Return Ada's credit?");
  assert.equal(back.body, "1 credit goes back to 20 Group Classes.");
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
  // Each says what it knows, whatever the other does not.
  assert.equal(by({ method: null }), "Mei, 1:22pm");
  const system = change({ method: "system", by: null, staff_name: null, at: null });
  assert.deepEqual([methodLabel(system.method), updatedByText(ZONE, system, CLASS_AT)], ["System", "–"]);
  assert.equal(methodLabel(null), "–");
});

test("CHK-86 what nobody recorded is a dash, never a name", () => {
  const unknown = change({ method: null, by: null, staff_name: null, at: null });
  assert.equal(updatedByText(ZONE, unknown, CLASS_AT), "–");
  assert.equal(methodLabel(unknown.method), "–");
  assert.equal(updatedByText(ZONE, change({ method: null, by: null, staff_name: null }), CLASS_AT), "1:22pm", "only when is known");
});

test("CHK-87, CHK-95 by any column, up or down, late cancels last either way and nothing to say after the rest", () => {
  const pkg = (name: string, remaining: number | null, expires_at: string | null) =>
    ({ name, remaining, expires_at }) as AttendanceRow["package"];
  const rows = [
    row("Zed", "attended", { change: change({ at: "2026-12-31T05:20:00.000Z" }), package: pkg("Ten", 4, "2027-02-01T00:00:00.000Z") }),
    row("Amy", "late_cancel", { change: change({ at: "2026-12-31T01:00:00.000Z" }), package: pkg("Ten", 9, "2027-01-02T00:00:00.000Z") }),
    row("Bob", "booked"),
    row("Cat", "attended", { change: change({ at: "2026-12-31T05:25:00.000Z" }), package: pkg("Unlimited", null, "2027-01-04T00:00:00.000Z") }),
    row("Dan", "no_show", { package: pkg("Five", 0, null) }),
  ];
  const names = (sort: Parameters<typeof sortRows>[1], down?: boolean) => sortRows(rows, sort, down).map((r) => r.name);
  assert.deepEqual(names("name"), ["Bob", "Cat", "Dan", "Zed", "Amy"]);
  assert.deepEqual(names("name", true), ["Zed", "Dan", "Cat", "Bob", "Amy"]);
  assert.deepEqual(names("updated"), ["Zed", "Cat", "Bob", "Dan", "Amy"]);
  assert.deepEqual(names("updated", true), ["Cat", "Zed", "Bob", "Dan", "Amy"]);
  assert.deepEqual(names("expires"), ["Cat", "Zed", "Bob", "Dan", "Amy"]);
  assert.deepEqual(names("left"), ["Dan", "Zed", "Cat", "Bob", "Amy"], "unlimited is the most there is");
  assert.deepEqual(names("package"), ["Dan", "Zed", "Cat", "Bob", "Amy"]);
  assert.deepEqual(names("status"), ["Bob", "Cat", "Zed", "Dan", "Amy"]);
  assert.equal(rows[0].name, "Zed", "the rows it was given are left as they were");
});

const listOf = (rows: AttendanceRow[], cancelled: AttendanceRow[] = []): AttendanceTable => {
  const n = (s: BookingStatus) => rows.filter((r) => r.status === s).length;
  return { totals: { booked: n("booked"), attended: n("attended"), no_show: n("no_show"), late_cancel: n("late_cancel") }, rows, cancelled };
};

test("CHK-94 a filter for each status somebody has, and for cancelled bookings and the waitlist; an empty one only while it is chosen", () => {
  const list = listOf(
    [row("Amy", "booked"), row("Bob", "attended"), row("Cat", "late_cancel")],
    // Dan is booked on again, so his older late cancel is under Cancelled.
    [row("Eve", "cancelled"), row("Dan", "late_cancel")],
  );
  const pills = (waiting: number, chosen: AttendanceFilter) => filterPills(list, waiting, chosen).map((f) => `${f.label} ${f.count}`);
  assert.deepEqual(pills(0, "all"), ["All 3", "Booked 1", "Attended 1", "Late cancel 1", "Cancelled 2"]);
  assert.deepEqual(pills(2, "no_show"), ["All 3", "Booked 1", "Attended 1", "No-show 0", "Late cancel 1", "Cancelled 2", "Waitlist 2"]);
  assert.deepEqual(filterPills(listOf([]), 0, "waitlist").map((f) => f.value), ["all", "waitlist"]);
  assert.deepEqual(rowsUnder(list, "late_cancel").map((r) => r.name), ["Cat"]);
  assert.deepEqual(rowsUnder(list, "cancelled").map((r) => r.name), ["Eve", "Dan"]);
});

test("CHK-94 a list that changes keeps everyone where they are, and puts anyone new in their place", () => {
  const here = (...gone: string[]) => (id: string) => !gone.includes(id);
  const before = keepOrder(null, ["Amy", "Bob", "Cat"], here());
  assert.deepEqual(before, ["Amy", "Bob", "Cat"]);
  // Amy is no longer under the filter, and Bea has joined it.
  const now = keepOrder(before, ["Bea", "Bob", "Cat"], here());
  assert.deepEqual(now, ["Bea", "Amy", "Bob", "Cat"]);
  assert.deepEqual(keepOrder(now, ["Bea", "Bob", "Zoe"], here("Cat")), ["Bea", "Amy", "Bob", "Zoe"]);
  // Nothing new: the very same list, so the page does not draw itself again.
  assert.equal(keepOrder(before, ["Bob", "Cat"], here()), before);
  // The filter pressed again starts afresh.
  assert.deepEqual(keepOrder(null, ["Bob", "Cat"], here()), ["Bob", "Cat"]);
});

test("CHK-106 the search and the filters are left out only while every client is in sight without them", () => {
  const people = (n: number) => Array.from({ length: n }, (_, i) => row(`Client ${i}`, "booked"));
  const ten = { rows: people(10), cancelled: [] };
  assert.equal(seenAtOnce(ten, 0, "all", ""), true);
  assert.equal(seenAtOnce({ rows: [], cancelled: [] }, 0, "all", ""), true);

  assert.equal(seenAtOnce({ rows: people(11), cancelled: [] }, 0, "all", ""), false, "there is a second page");
  assert.equal(seenAtOnce({ ...ten, cancelled: [row("Dan", "cancelled")] }, 0, "all", ""), false, "someone cancelled");
  assert.equal(seenAtOnce(ten, 1, "all", ""), false, "someone is waiting");
  assert.equal(seenAtOnce(ten, 0, "attended", ""), false, "a filter is on");
  assert.equal(seenAtOnce(ten, 0, "all", "ann"), false, "a search is on");
});

test("CHK-100 pages of ten say which rows they hold, and a page past the end is the last", () => {
  const people = Array.from({ length: 15 }, (_, i) => i + 1);
  const at = (page: number, items = people) => {
    const p = pageOf(items, page);
    return [p.items.length, `${p.from}–${p.to}`, p.page, p.pages];
  };
  assert.deepEqual(at(0), [10, "1–10", 0, 2]);
  assert.deepEqual(at(1), [5, "11–15", 1, 2]);
  assert.deepEqual(at(7), [5, "11–15", 1, 2]);
  assert.deepEqual(at(0, people.slice(0, 10)), [10, "1–10", 0, 1]);
  assert.equal(pageOf([], 0).pages, 1);
});

test("who changed it and when are told apart, so the time can go under the name", () => {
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
  await changeStatus(api, "admin", { booking_id: "b1", status: "booked" }, choice("attended", { confirm: false }));
  await changeStatus(api, "instructor", { booking_id: "b2", status: "attended" }, choice("no_show"));
  await changeStatus(api, "admin", { booking_id: "b3", status: "cancelled" }, broughtBack("booked", { full: true }), { allow_clash: true });
  assert.deepEqual(calls, [
    ["/portal/admin/bookings/b1/status", { from: "booked", to: "attended" }],
    // With what the question said becomes of the credit, and that the class is full.
    ["/portal/instructor/bookings/b2/status", { from: "attended", to: "no_show", credit: "kept" }],
    ["/portal/admin/bookings/b3/status", { from: "cancelled", to: "booked", credit: "taken", overbook: true, allow_clash: true }],
  ]);
});

test("a refused change shows the server's sentence, and its own words where the server sends none", () => {
  const refused = (body: object) => changeRefusal(new ApiError(409, body, "/x"));
  assert.equal(refused({ error: "status_changed", message: "Someone else changed this." }), "Someone else changed this.");
  assert.equal(refused({ error: "session_not_started" }), "This hasn't started yet. A no-show can be marked once it has.");
  assert.equal(refused({ error: "odd" }), "Couldn't save that (HTTP 409).");
  assert.equal(changeRefusal(new TypeError("fetch failed")), "Couldn't save that. Check the connection.");
});
