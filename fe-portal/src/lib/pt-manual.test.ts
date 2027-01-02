import test from "node:test";
import assert from "node:assert";
import { ApiError, type Api } from "./api";
import {
  addMemberBody,
  canCancelSession,
  canAddMember,
  canAddPastMember,
  canTakeBackSession,
  downgradeConfirm,
  downgradeLeaving,
  fetchSeatCandidates,
  isManual,
  ptCancelConfirm,
  ptCancelWording,
  scheduledCancelOffer,
  retypeBody,
  sessionActionErrorMessage,
  manualSessionBody,
  manualSessionErrorMessage,
  seatChoice,
  seatLimit,
  seatWarnings,
  sessionStartIso,
  type ManualSeat,
  type SeatCandidate,
} from "./pt-manual";
import { confirmPast } from "./past-time";

// The dates these tests read are instants that fall on Singapore calendar days,
// and the page words them on the studio's clock, which is passed in: the
// runner's own zone is irrelevant.
const SG = "Asia/Singapore";

const cand = (over: Partial<SeatCandidate>): SeatCandidate => ({
  id: "p",
  name: "10 Private Sessions",
  session_type: "1on1",
  sessions_left: 4,
  expires_at: "2031-05-01T00:00:00.000Z",
  bound_instructor: null,
  eligible: true,
  reason: null,
  warnings: [],
  activation_end_if_picked: null,
  ...over,
});

/* ── which package pays a seat ── */

test("PT-105 one Eligible package is pre-selected with no select; none says why the member can't be added", () => {
  const one = seatChoice({
    default_client_package_id: "a",
    packages: [cand({ id: "a" }), cand({ id: "b", eligible: false, reason: "insufficient_pt_credit" })],
  }, SG);
  assert.strictEqual(one.choosable, false);
  assert.strictEqual(one.defaultId, "a");
  assert.strictEqual(one.refusal, null);

  const none = seatChoice({
    default_client_package_id: null,
    packages: [cand({ id: "b", eligible: false, reason: "package_expired" })],
  }, SG);
  assert.strictEqual(none.defaultId, null);
  assert.strictEqual(none.refusal, "This member has no PT package that can pay for this session.");

  const empty = seatChoice({ default_client_package_id: null, packages: [] }, SG);
  assert.strictEqual(empty.refusal, "This member holds no PT package.");
});

test("PT-105 more than one Eligible package offers a select naming each, Ineligible ones greyed with their reason", () => {
  const choice = seatChoice({
    default_client_package_id: "run",
    packages: [
      cand({ id: "run" }),
      cand({
        id: "dorm",
        name: "5 Duo Sessions",
        session_type: "2on1",
        sessions_left: 5,
        expires_at: null,
        bound_instructor: { id: "i2", name: "Robin" },
        activation_end_if_picked: "2031-08-10T04:00:00.000Z",
        warnings: ["session_type_mismatch"],
      }),
      cand({ id: "empty", sessions_left: 0, eligible: false, reason: "insufficient_pt_credit" }),
      cand({ id: "theirs", eligible: false, reason: "bound_to_other_instructor", bound_instructor: { id: "i2", name: "Robin" } }),
    ],
  }, SG);
  assert.strictEqual(choice.choosable, true);
  assert.strictEqual(choice.defaultId, "run");
  assert.deepStrictEqual(
    choice.options.map((o) => [o.id, o.label, o.disabled, o.note]),
    [
      ["run", "10 Private Sessions · 4 sessions left · 1-on-1 · ends 1 May 2031", false, null],
      [
        "dorm",
        "5 Duo Sessions · 5 sessions left · 2-on-1 · bound to Robin",
        false,
        "Starts today, runs until 10 Aug 2031",
      ],
      ["empty", "10 Private Sessions · 0 sessions left · 1-on-1 · ends 1 May 2031", true, "No sessions left"],
      [
        "theirs",
        "10 Private Sessions · 4 sessions left · 1-on-1 · bound to Robin · ends 1 May 2031",
        true,
        "Bound to another instructor",
      ],
    ],
  );
});

test("RFD-52 a PT package being refunded is greyed with that reason, and a refused seat or type change says so", () => {
  const choice = seatChoice({
    default_client_package_id: "run",
    packages: [cand({ id: "going", eligible: false, reason: "package_refund_in_progress" }), cand({ id: "run" })],
  }, SG);
  assert.deepStrictEqual(choice.options.map((o) => [o.id, o.disabled, o.note]), [
    ["going", true, "Being refunded"],
    ["run", false, null],
  ]);
  const refused = new ApiError(409, { error: "package_refund_in_progress" });
  const copy = "That package is being refunded, so it can't be used.";
  assert.strictEqual(manualSessionErrorMessage(refused, SG), copy);
  assert.strictEqual(sessionActionErrorMessage(refused, "Couldn't change the type", SG), copy);
});

test("RFD-65 a PT package whose payment is disputed is greyed with that reason, and a refused seat says so", () => {
  const choice = seatChoice({
    default_client_package_id: "run",
    packages: [cand({ id: "held", eligible: false, reason: "package_payment_disputed" }), cand({ id: "run" })],
  }, SG);
  assert.strictEqual(choice.options[0]!.note, "Payment disputed");
  assert.match(manualSessionErrorMessage(new ApiError(409, { error: "package_payment_disputed" }), SG), /disputed/);
});

test("PT-105 a 1on1 seats one member and a 2on1 two", () => {
  assert.strictEqual(seatLimit("1on1"), 1);
  assert.strictEqual(seatLimit("2on1"), 2);
});

/* ── the warnings staff may accept ── */

test("PT-106 the chosen package's warnings are worded for the session they are about", () => {
  const p = cand({
    session_type: "2on1",
    bound_instructor: { id: "i2", name: "Robin" },
    warnings: ["session_type_mismatch", "bound_to_other_instructor"],
  });
  assert.deepStrictEqual(seatWarnings(p, "1on1"), [
    "This is a 2-on-1 package on a 1-on-1 session.",
    "This package is bound to Robin.",
  ]);
  assert.deepStrictEqual(seatWarnings(cand({}), "1on1"), []);
});

/* ── saving ── */

const seat = (over: Partial<ManualSeat>): ManualSeat => ({
  clientId: "c1",
  name: "Sam",
  packageId: "p1",
  warned: false,
  accepted: false,
  ready: true,
  readError: null,
  ...over,
});

const FIELDS = {
  sessionType: "2on1" as const,
  instructorId: "i1",
  locationId: "l1",
  roomId: "r1",
  date: "2031-04-02",
  startTime: "09:00",
  endTime: "10:00",
  pay: "",
  timezone: SG,
};

test("PT-107 saving sends each member with their package, and override only when staff accepted a warning", () => {
  const plain = manualSessionBody(FIELDS, [seat({})], "admin");
  assert.ok(typeof plain !== "string");
  assert.deepStrictEqual(plain.members, [{ client_id: "c1", client_package_id: "p1" }]);
  assert.strictEqual(plain.override, undefined);
  assert.strictEqual(plain.instructor_id, "i1");
  assert.strictEqual(plain.instructor_pay_sgd, null);
  assert.strictEqual(plain.session_type, "2on1");
  // 09:00 on the studio's clock: 01:00 UTC in Singapore.
  assert.strictEqual(plain.starts_at, "2031-04-02T01:00:00.000Z");
  assert.strictEqual(plain.ends_at, "2031-04-02T02:00:00.000Z");

  const accepted = manualSessionBody(
    FIELDS,
    [seat({}), seat({ clientId: "c2", packageId: "p2", warned: true, accepted: true })],
    "admin",
  );
  assert.ok(typeof accepted !== "string");
  assert.strictEqual(accepted.override, true);
  assert.strictEqual(accepted.members.length, 2);
});

test("TEN-136 a private session's date and times are wall times at the studio, so Sydney's 18:00 is not Singapore's, and one on a daylight-saving day keeps its hour", () => {
  const sydney = manualSessionBody({ ...FIELDS, date: "2031-04-02", startTime: "18:00", endTime: "19:00", timezone: "Australia/Sydney" }, [seat({})], "admin");
  assert.ok(typeof sydney !== "string");
  // 18:00 AEDT (UTC+11, daylight saving runs to 6 April) on 2 April 2031 is 07:00 UTC; 19:00 is 08:00 UTC.
  assert.strictEqual(sydney.starts_at, "2031-04-02T07:00:00.000Z");
  assert.strictEqual(sydney.ends_at, "2031-04-02T08:00:00.000Z");
  const singapore = manualSessionBody({ ...FIELDS, date: "2031-04-02", startTime: "18:00", endTime: "19:00", timezone: SG }, [seat({})], "admin");
  assert.ok(typeof singapore !== "string");
  assert.strictEqual(singapore.starts_at, "2031-04-02T10:00:00.000Z");

  // The same wall time, the day the clocks go back in Sydney (6 April 2031) and the day before: an hour apart in UTC.
  assert.strictEqual(sessionStartIso("Australia/Sydney", "2031-04-05", "18:00"), "2031-04-05T07:00:00.000Z");
  assert.strictEqual(sessionStartIso("Australia/Sydney", "2031-04-06", "18:00"), "2031-04-06T08:00:00.000Z");
  // Typed text that is no time is no instant, and the form says so.
  assert.strictEqual(sessionStartIso(SG, "2031-04-05", ""), null);
  assert.strictEqual(
    manualSessionBody({ ...FIELDS, startTime: "", timezone: "Australia/Sydney" }, [seat({})], "admin"),
    "Pick a valid date and time.",
  );
});

test("PT-107 the instructor's save names no instructor and no pay: the route runs it as them, an admin prices it", () => {
  const body = manualSessionBody({ ...FIELDS, pay: "80" }, [seat({})], "instructor");
  assert.ok(typeof body !== "string");
  assert.strictEqual("instructor_id" in body, false);
  assert.strictEqual("instructor_pay_sgd" in body, false);
  const admin = manualSessionBody({ ...FIELDS, pay: "80" }, [seat({})], "admin");
  assert.ok(typeof admin !== "string");
  assert.strictEqual(admin.instructor_pay_sgd, 80);
});

test("PT-107 saving is refused with nobody on it, too many for the type, a member who can't pay, or a warning not accepted", () => {
  assert.strictEqual(manualSessionBody(FIELDS, [], "admin"), "Add at least one member.");
  assert.strictEqual(
    manualSessionBody({ ...FIELDS, sessionType: "1on1" }, [seat({}), seat({ clientId: "c2" })], "admin"),
    "A 1-on-1 takes one member. Remove one, or make it a 2-on-1.",
  );
  assert.strictEqual(
    manualSessionBody(FIELDS, [seat({ packageId: null })], "admin"),
    "Sam has no package that can pay. Remove them to save.",
  );
  assert.strictEqual(
    manualSessionBody(FIELDS, [seat({ ready: false })], "admin"),
    "Still reading Sam's packages.",
  );
  assert.strictEqual(
    manualSessionBody(FIELDS, [seat({ ready: false, packageId: null, readError: "That member's account is blocked." })], "admin"),
    "Sam can't be added: That member's account is blocked. Remove them to save.",
  );
  assert.strictEqual(
    manualSessionBody(FIELDS, [seat({ warned: true })], "admin"),
    "Sam's package needs Add anyway, or pick another.",
  );
});

test("PT-107 saving is refused, as the class form is, without a location, room, instructor or a time range", () => {
  assert.strictEqual(manualSessionBody({ ...FIELDS, roomId: "" }, [seat({})], "admin"), "Pick a location and room.");
  assert.strictEqual(manualSessionBody({ ...FIELDS, instructorId: "" }, [seat({})], "admin"), "Pick an instructor.");
  // The instructor route runs the session as the caller; nothing to pick.
  assert.ok(typeof manualSessionBody({ ...FIELDS, instructorId: "" }, [seat({})], "instructor") !== "string");
  assert.strictEqual(
    manualSessionBody({ ...FIELDS, endTime: "09:00" }, [seat({})], "admin"),
    "End time must be after start time.",
  );
  assert.strictEqual(manualSessionBody({ ...FIELDS, date: "" }, [seat({})], "admin"), "Pick a date.");
  assert.strictEqual(
    manualSessionBody({ ...FIELDS, pay: "-5" }, [seat({})], "admin"),
    "Instructor pay can't be negative.",
  );
});

test("PAYR-33 a private session added by hand is not saved with pay that is not an amount", () => {
  const body = manualSessionBody({ ...FIELDS, pay: "8-0" }, [seat({})], "admin");
  assert.match(String(body), /amount like 80 or 80\.50/);
});

test("PT-107 a refused create is worded from its code; a clash passes the backend's own sentence through", () => {
  assert.strictEqual(
    manualSessionErrorMessage(new ApiError(409, { error: "insufficient_pt_credit" }), SG),
    "That package has no sessions left.",
  );
  assert.strictEqual(
    manualSessionErrorMessage(new ApiError(403, { error: "bound_to_other_instructor" }), SG),
    "That package is bound to another instructor. Ask an admin to add this member.",
  );
  assert.strictEqual(
    manualSessionErrorMessage(new ApiError(409, { error: "schedule_conflict", message: "Studio A is booked by Flow." }), SG),
    "Studio A is booked by Flow.",
  );
  assert.strictEqual(
    manualSessionErrorMessage(new ApiError(400, { error: "room_location_mismatch" }), SG),
    "That room belongs to a different location.",
  );
  assert.strictEqual(manualSessionErrorMessage(new ApiError(500, null), SG), "Couldn't create the session (HTTP 500).");
});

/* ── after it exists: the detail page ── */

const attendee = (id: string, isRequester: boolean) => ({ id, name: id === "c1" ? "Sam" : "Kim", is_requester: isRequester });

test("PT-111 adding a member sends their package, and override only when staff accepted a warning; one who can't pay is refused", () => {
  assert.deepStrictEqual(addMemberBody(seat({})), { client_id: "c1", client_package_id: "p1" });
  assert.deepStrictEqual(addMemberBody(seat({ warned: true, accepted: true })), {
    client_id: "c1",
    client_package_id: "p1",
    override: true,
  });
  assert.strictEqual(addMemberBody(seat({ warned: true })), "Sam's package needs Add anyway, or pick another.");
  assert.strictEqual(addMemberBody(seat({ packageId: null })), "Sam has no package that can pay.");
  assert.strictEqual(addMemberBody(seat({ ready: false })), "Still reading Sam's packages.");
  assert.strictEqual(
    addMemberBody(seat({ ready: false, packageId: null, readError: "That member's account is blocked." })),
    "Sam can't be added: That member's account is blocked.",
  );
});

test("PT-111 a seat is free to fill only on an active manual session with fewer members than its type seats", () => {
  const session = { origin: "portal" as const, lifecycle: "active" as const, session_type: "2on1" as const };
  assert.strictEqual(canAddMember({ ...session, clients: [attendee("c1", true)] }), true);
  assert.strictEqual(canAddMember({ ...session, clients: [attendee("c1", true), attendee("c2", false)] }), false);
  assert.strictEqual(canAddMember({ ...session, session_type: "1on1", clients: [] }), true);
  assert.strictEqual(canAddMember({ ...session, origin: "member", clients: [attendee("c1", true)] }), false);
  assert.strictEqual(canAddMember({ ...session, lifecycle: "cancelled", clients: [attendee("c1", true)] }), false);
  assert.strictEqual(isManual({ origin: "portal" }), true);
  assert.strictEqual(isManual({ origin: "member" }), false);
  assert.strictEqual(isManual({ origin: null }), false);
});

test("PT-205 Add member is offered while a manual session runs and gone once it has ended", () => {
  const session = {
    origin: "portal" as const,
    lifecycle: "active" as const,
    session_type: "2on1" as const,
    clients: [attendee("c1", true)],
    ends_at: "2031-05-01T10:00:00.000Z",
  };
  assert.strictEqual(canAddMember(session, new Date("2031-05-01T09:59:59.000Z")), true);
  assert.strictEqual(canAddMember(session, new Date("2031-05-01T10:00:00.000Z")), false);
});

test("PT-112 a downgrade to 1-on-1 names the partner it takes off; the request's client stays", () => {
  const both = [attendee("c1", false), attendee("c2", true)];
  assert.deepStrictEqual(downgradeLeaving(both).map((c) => c.id), ["c1"]);
  assert.strictEqual(
    downgradeConfirm(both),
    "Change this session to 1-on-1? Sam is taken off it and gets their session back on their own package, unless that package has been refunded.",
  );
  assert.deepStrictEqual(downgradeLeaving([attendee("c2", true)]), []);
  assert.strictEqual(downgradeConfirm([attendee("c2", true)]), "Change this session to 1-on-1?");
});

test("PT-112 a downgrade sends only the type; an upgrade needs the partner, who pays from their own package", () => {
  assert.deepStrictEqual(retypeBody("1on1", null), { session_type: "1on1" });
  assert.strictEqual(retypeBody("2on1", null), "Add the partner who joins the 2-on-1.");
  assert.deepStrictEqual(retypeBody("2on1", seat({ clientId: "c2", packageId: "p2" })), {
    session_type: "2on1",
    co_client_id: "c2",
    co_client_package_id: "p2",
  });
  assert.deepStrictEqual(retypeBody("2on1", seat({ warned: true, accepted: true })), {
    session_type: "2on1",
    co_client_id: "c1",
    co_client_package_id: "p1",
    override: true,
  });
  assert.strictEqual(retypeBody("2on1", seat({ warned: true })), "Sam's package needs Add anyway, or pick another.");
});

test("PT-113 a refused remove, add, type change or cancel is worded from its code", () => {
  const says = (status: number, error: string) => sessionActionErrorMessage(new ApiError(status, { error }), "Couldn't remove them", SG);
  assert.strictEqual(says(409, "booking_attended"), "That member is marked attended, so their seat can't be given back.");
  assert.strictEqual(says(409, "session_ended"), "This session has ended, so its members can't change.");
  assert.strictEqual(says(409, "session_cancelled"), "This session has been cancelled.");
  assert.strictEqual(says(403, "not_your_session"), "This session is not one you are teaching.");
  assert.strictEqual(says(409, "not_a_manual_session"), "Only a session staff added manually can change its members.");
  assert.strictEqual(says(404, "booking_not_found"), "That member is no longer on this session.");
  assert.strictEqual(says(400, "partner_required"), "Add the partner who joins the 2-on-1.");
  assert.strictEqual(says(409, "session_full"), "This session has no free seat.");
  assert.strictEqual(says(409, "cannot_cancel"), "This session can no longer be cancelled.");
  // PT-129, PT-130: a cancel once the session has begun.
  assert.strictEqual(
    says(422, "session_already_started"),
    "This session has already started, so it can no longer be cancelled.",
  );
  // The seat rule's refusals read as they do on create.
  assert.strictEqual(says(409, "insufficient_pt_credit"), "That package has no sessions left.");
  assert.strictEqual(says(500, "boom"), "Couldn't remove them (HTTP 500).");
  assert.strictEqual(sessionActionErrorMessage(new Error("offline"), "Couldn't remove them", SG), "Network error");
});

test("PT-163 a type change the server refuses because the session has started shows its sentence, where a refused cancel keeps the cancel wording", () => {
  const sentence = "This session has already started, so its type can no longer change.";
  assert.strictEqual(
    sessionActionErrorMessage(new ApiError(422, { error: "session_already_started", message: sentence }), "Couldn't change the type", SG),
    sentence,
  );
  assert.strictEqual(
    sessionActionErrorMessage(new ApiError(422, { error: "session_already_started" }), "Couldn't cancel", SG),
    "This session has already started, so it can no longer be cancelled.",
  );
});

test("PT-113 PT-150 cancelling a private session says each member is paid back on their own package, unless it was refunded", () => {
  assert.strictEqual(
    ptCancelConfirm({ origin: "portal" }),
    "Cancel this private session? Each member gets their session back on the package it was paid from, unless that package has been refunded.",
  );
  assert.strictEqual(
    ptCancelConfirm({ origin: "member" }),
    "Cancel this private session? The member who asked for it gets their session back on the package it was paid from, unless that package has been refunded.",
  );
});

test("PT-184 a scheduled request with no session is offered Cancel request, worded without a session; one with a session keeps Cancel session until it starts", () => {
  const now = new Date("2031-05-01T08:00:00.000Z");
  const withSession = (starts_at: string) => ({ status: "scheduled" as const, session: { starts_at } });

  assert.deepStrictEqual(scheduledCancelOffer({ status: "scheduled", session: null }, now), "cancel_request");
  assert.deepStrictEqual(scheduledCancelOffer(withSession("2031-05-01T09:00:00.000Z"), now), "cancel_session");
  assert.deepStrictEqual(scheduledCancelOffer(withSession("2031-05-01T07:00:00.000Z"), now), "started");

  assert.deepStrictEqual(ptCancelWording({ status: "pending", session: null }), {
    title: "Cancel request",
    consequence: "Cancel this pending request? The sessions it was holding go back to the requester's package.",
  });
  const sessionless = ptCancelWording({ status: "scheduled", session: null });
  assert.strictEqual(sessionless.title, "Cancel request");
  assert.match(sessionless.consequence, /no session on the Schedule/);
  assert.match(sessionless.consequence, /go back to the requester's package/);
  assert.strictEqual(ptCancelWording({ status: "scheduled", session: { starts_at: "2031-05-01T09:00:00.000Z" } }).title, "Cancel session");
});

test("PT-151 staff are offered Cancel session only before the session starts", () => {
  const at = (iso: string) => new Date(iso);
  const s = { lifecycle: "active" as const, starts_at: "2031-05-01T09:00:00.000Z" };
  assert.strictEqual(canCancelSession(s, at("2031-05-01T08:59:59.000Z")), true);
  assert.strictEqual(canCancelSession(s, at("2031-05-01T09:00:00.000Z")), false, "the backend refuses from the start");
  assert.strictEqual(canCancelSession(s, at("2031-05-01T09:30:00.000Z")), false, "ongoing");
  assert.strictEqual(canCancelSession(s, at("2031-05-01T12:00:00.000Z")), false, "ended unticked");
  assert.strictEqual(
    canCancelSession({ ...s, lifecycle: "cancelled" }, at("2031-04-30T09:00:00.000Z")),
    false,
    "already cancelled",
  );
});

test("PT-230 a past start is asked about once, on the studio's clock, and only a yes sends allow_past; a start still to come is not asked about", async () => {
  const now = new Date("2027-01-02T07:00:00.000Z");
  const asked: string[] = [];
  const say = (answer: boolean) => (message: string) => {
    asked.push(message);
    return Promise.resolve(answer);
  };
  // A private session gives its start alone, so one already running is asked about.
  const ask = (iso: string, answer: boolean) => confirmPast("session", SG, { startsAt: new Date(iso) }, now, say(answer));

  assert.deepStrictEqual(await ask("2027-01-02T07:00:01.000Z", false), {});
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(await ask("2027-01-02T03:00:00.000Z", true), { allow_past: true });
  assert.strictEqual(await ask("2026-01-02T03:00:00.000Z", false), null);
  assert.deepStrictEqual(asked, [
    "This session is in the past: Sat 2 Jan, 11:00am. Add it anyway?",
    "This session is in the past: Fri 2 Jan 2026, 11:00am. Add it anyway?",
  ]);
});

test("PT-231 an ended manual session with a free seat can still be filled, and an Admin is offered Cancel on a started one the server says staff put on", () => {
  const now = new Date("2027-01-02T07:00:00.000Z");
  const held = {
    origin: "portal" as const,
    lifecycle: "active" as const,
    session_type: "2on1" as const,
    clients: [{ id: "a", name: "A", is_requester: true }],
    ends_at: "2027-01-02T04:00:00.000Z",
  };
  assert.strictEqual(canAddPastMember(held, now), true);
  assert.strictEqual(canAddPastMember({ ...held, session_type: "1on1" }, now), false, "full");
  assert.strictEqual(canAddPastMember({ ...held, origin: "member" }, now), false);
  assert.strictEqual(canAddPastMember({ ...held, ends_at: "2027-01-02T08:00:00.000Z" }, now), false, "not over yet");

  const started = { lifecycle: "active" as const, starts_at: "2027-01-02T03:00:00.000Z", cancellable_after_start: true };
  assert.strictEqual(canTakeBackSession(started, now), true);
  assert.strictEqual(canTakeBackSession({ ...started, cancellable_after_start: false }, now), false);
  assert.strictEqual(canTakeBackSession({ ...started, lifecycle: "cancelled" }, now), false);
  assert.strictEqual(canTakeBackSession({ ...started, starts_at: "2027-01-03T03:00:00.000Z" }, now), false);
});

test("PT-159 the package read sends the chosen start, and a package that ends before it is greyed with its end", async () => {
  const startsAt = sessionStartIso(SG, "2031-05-02", "09:00");
  // 09:00 on the studio's clock is 01:00 UTC in Singapore, whatever the runner's zone.
  assert.strictEqual(startsAt, "2031-05-02T01:00:00.000Z");
  assert.strictEqual(sessionStartIso(SG, "", "09:00"), null);

  const asked: [string, unknown][] = [];
  const api = {
    get: async (path: string, query: unknown) => {
      asked.push([path, query]);
      return { default_client_package_id: null, packages: [] };
    },
  } as unknown as Api;
  await fetchSeatCandidates(api, "admin", { clientId: "c", sessionType: "1on1", instructorId: "i", startsAt });
  await fetchSeatCandidates(api, "instructor", { clientId: "c", sessionType: "1on1", instructorId: "i", startsAt });
  assert.deepStrictEqual(asked, [
    [
      "/portal/admin/pt-sessions/seat-candidates",
      { client_id: "c", session_type: "1on1", instructor_id: "i", starts_at: startsAt },
    ],
    ["/portal/instructor/pt-requests/seat-candidates", { client_id: "c", session_type: "1on1", starts_at: startsAt }],
  ]);

  const choice = seatChoice({
    default_client_package_id: "long",
    packages: [
      cand({ id: "run", eligible: false, reason: "package_expires_before_session", expires_at: "2031-05-01T04:00:00.000Z" }),
      cand({
        id: "short",
        eligible: false,
        reason: "package_expires_before_session",
        expires_at: null,
        activation_end_if_picked: "2031-04-30T04:00:00.000Z",
      }),
      cand({ id: "long", expires_at: null, activation_end_if_picked: "2031-07-29T04:00:00.000Z" }),
    ],
  }, SG);
  assert.strictEqual(choice.defaultId, "long");
  assert.strictEqual(choice.choosable, false);
  assert.deepStrictEqual(
    choice.options.map((o) => [o.id, o.disabled, o.note]),
    [
      ["run", true, "Ends 1 May 2031, before this session"],
      ["short", true, "Would run until 30 Apr 2031, before this session"],
      ["long", false, "Starts today, runs until 29 Jul 2031"],
    ],
  );
});
