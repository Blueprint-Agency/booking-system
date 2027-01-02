import test from "node:test";
import assert from "node:assert";
import {
  ptBookingWindowProblem,
  ptFilterFor,
  ptInitialInstructor,
  ptMainChoices,
  ptNoteOrNull,
  ptOffProposal,
  ptRequestSummary,
  ptScheduleProblem,
  ptSessionOutcome,
  ptSlotLabel,
  type ApiPtRequest,
} from "./pt-requests";

const req = (over: Partial<ApiPtRequest>): ApiPtRequest => ({
  id: "r1",
  status: "scheduled",
  session_type: "2on1",
  message: "Mornings please",
  schedule_note: null,
  cancel_note: null,
  origin: "member",
  created_at: "2031-04-01T00:00:00.000Z",
  expires_at: "2031-04-08T00:00:00.000Z",
  resolved_at: null,
  refund_outcome: null,
  client: { id: "c1", name: "Sam", email: "sam@example.test", photo_url: null },
  class_type: { id: "t1", name: "Mobility" },
  location: { id: "l1", name: "Studio" },
  co_client: { clientId: null, name: "Kim", email: "kim@example.test" },
  bound_instructor: { id: "i1", name: "Ana" },
  slots: [
    { proposed_date: "2031-04-02", start_time: "09:00:00", end_time: null },
    { proposed_date: "2031-04-03", start_time: "10:00:00", end_time: null },
  ],
  session: null,
  ...over,
});

const SINGAPORE = "Asia/Singapore";

/** Runs `check` with the clock at `now`, so "the current year" is the test's own. */
function on(now: string, check: () => void) {
  const realNow = Date.now;
  Date.now = () => Date.parse(now);
  try {
    check();
  } finally {
    Date.now = realNow;
  }
}

test("PT-110 a member's request lists its type, class type, first proposed slot and partner", () => {
  on("2031-03-01T00:00:00Z", () => {
    assert.deepStrictEqual(ptRequestSummary(SINGAPORE, req({})), {
      what: "2-on-1, Mobility",
      when: "Wed 2 Apr, 09:00 and 1 more",
      who: "Partner Kim needs an account, with Ana",
    });
    assert.deepStrictEqual(ptRequestSummary(SINGAPORE, req({ co_client: null, bound_instructor: null })).who, "Partner needs an account");
    assert.deepStrictEqual(ptRequestSummary(SINGAPORE, req({ session_type: "1on1", co_client: null })).who, "With Ana");
  });
});

test("PT-110 a manual session is marked Manual, with no proposed slot, class type or partner hint", () => {
  const manual = req({
    origin: "portal",
    message: null,
    expires_at: null,
    class_type: null,
    slots: [],
    bound_instructor: null,
    co_client: { clientId: "c2", name: "Kim", email: "kim@example.test" },
    session: {
      id: "s1",
      starts_at: "2031-04-02T01:00:00.000Z",
      ends_at: "2031-04-02T02:00:00.000Z",
      instructor_name: "Ana",
      room_name: "Room 1",
    },
  });
  on("2031-03-01T00:00:00Z", () => {
    assert.deepStrictEqual(ptRequestSummary(SINGAPORE, manual), {
      what: "2-on-1, manual",
      when: "Wed 2 Apr, 9:00am",
      who: "Partner Kim, with Ana, Room 1",
    });
  });
});

test("PT-110 a cancelled request says whether its session came back, and any other says nothing of it", () => {
  const outcome = (over: Partial<ApiPtRequest>) => ptSessionOutcome(req(over));
  assert.strictEqual(outcome({ status: "cancelled_before_scheduled" }), "Returned");
  assert.strictEqual(outcome({ status: "cancelled_after_scheduled", refund_outcome: "session_returned" }), "Returned");
  assert.strictEqual(outcome({ status: "cancelled_after_scheduled", refund_outcome: "forfeited" }), "Forfeited");
  assert.strictEqual(outcome({ status: "cancelled_after_scheduled", refund_outcome: "n_a" }), null);
  assert.strictEqual(outcome({ status: "pending" }), null);
});

test("PT-121 a time on none of the member's proposals offers a note; one of them, or a request with none, does not", () => {
  const slots = [
    { proposed_date: "2031-04-03", start_time: "09:00:00", end_time: null },
    { proposed_date: "2031-04-04", start_time: "18:30:00", end_time: null },
  ];
  // A start-only proposal leaves the length to the studio: any end is on it.
  assert.strictEqual(ptOffProposal(slots, "2031-04-03", "09:00", "10:00"), false);
  assert.strictEqual(ptOffProposal(slots, "2031-04-04", "18:30", "20:00"), false);
  assert.strictEqual(ptOffProposal(slots, "2031-04-03", "10:00", "11:00"), true, "another time that day");
  assert.strictEqual(ptOffProposal(slots, "2031-04-05", "09:00", "10:00"), true, "a proposed time on another day");
  assert.strictEqual(ptOffProposal([], "2031-04-05", "09:00", "10:00"), false, "a manual session proposed nothing");
});

test("PT-121 on an older request that proposed an end, a different end is off the proposal", () => {
  const slots = [{ proposed_date: "2031-04-03", start_time: "09:00:00", end_time: "10:00:00" }];
  assert.strictEqual(ptOffProposal(slots, "2031-04-03", "09:00", "10:00"), false);
  assert.strictEqual(ptOffProposal(slots, "2031-04-03", "09:00", "11:00"), true);
});

test("PT-123 a Book in advance window is saved only with a minimum no later than the maximum, in whole days", () => {
  assert.strictEqual(ptBookingWindowProblem(3, 7), null);
  assert.strictEqual(ptBookingWindowProblem(7, 7), null);
  assert.match(ptBookingWindowProblem(8, 7) ?? "", /minimum/);
  assert.match(ptBookingWindowProblem(0, 7) ?? "", /whole days/);
  assert.match(ptBookingWindowProblem(3, 1.5) ?? "", /whole days/);
  assert.match(ptBookingWindowProblem(3, Number.NaN) ?? "", /whole days/);
});

test("PT-194 the scheduling form starts on the Bound Instructor while they are active, and otherwise on nobody", () => {
  const active = [{ id: "i1" }, { id: "i2" }];
  assert.strictEqual(ptInitialInstructor({ id: "i2" }, active), "i2");
  assert.strictEqual(ptInitialInstructor(null, active), "");
  assert.strictEqual(ptInitialInstructor({ id: "archived" }, active), "");
});

test("STF-68 an existing session's Main picker keeps everyone already on it once they can't be chosen for PT, and lists them once while they can", () => {
  const offered = [{ id: "i1", name: "Asha" }];
  const off = { id: "i9", name: "Ben" };
  assert.deepStrictEqual(ptMainChoices(offered, [offered[0]!, off]), [off, ...offered]);
  assert.deepStrictEqual(ptMainChoices(offered, [offered[0]!]), offered);
  assert.deepStrictEqual(ptMainChoices(offered, []), offered);
});

test("PT-194 a session is not scheduled until an admin picks who runs it, and the form says which choice is missing", () => {
  const picked = { instructorId: "i1", locationId: "l1", roomId: "r1" };
  assert.strictEqual(ptScheduleProblem(picked, "admin"), null);
  assert.match(ptScheduleProblem({ ...picked, instructorId: "" }, "admin") ?? "", /instructor/);
  assert.match(ptScheduleProblem({ ...picked, locationId: "", roomId: "" }, "admin") ?? "", /location/);
  assert.match(ptScheduleProblem({ ...picked, roomId: "" }, "admin") ?? "", /room/);
  // An Instructor runs it themselves.
  assert.strictEqual(ptScheduleProblem({ ...picked, instructorId: "" }, "instructor"), null);
});

test("PT-212 a proposed slot reads as a day and a time, not a raw date", () => {
  on("2027-01-01T00:00:00Z", () => {
    const slot = { proposed_date: "2027-01-03", start_time: "10:00:00", end_time: null };
    assert.strictEqual(ptSlotLabel(SINGAPORE, slot), "Sun 3 Jan, 10:00");
    assert.strictEqual(ptSlotLabel(SINGAPORE, { ...slot, end_time: "11:00:00" }), "Sun 3 Jan, 10:00–11:00");
  });
});

test("PT-223 a proposed slot says its year when it is not the studio's current one", () => {
  // 14:30 UTC on 31 December: 2027 already in Sydney, still 2026 in Singapore.
  on("2026-12-31T14:30:00Z", () => {
    const slot = { proposed_date: "2027-01-03", start_time: "10:00:00", end_time: null };
    assert.strictEqual(ptSlotLabel("Australia/Sydney", slot), "Sun 3 Jan, 10:00");
    assert.strictEqual(ptSlotLabel(SINGAPORE, slot), "Sun 3 Jan 2027, 10:00");
    const summary = ptRequestSummary(SINGAPORE, req({ session_type: "1on1" }));
    assert.strictEqual(summary.what, "1-on-1, Mobility");
    assert.match(summary.when ?? "", /^Wed 2 Apr 2031, 09:00/);
  });
});

test("PT-121 a note of only spaces is no note", () => {
  assert.strictEqual(ptNoteOrNull("  Coach is away.  "), "Coach is away.");
  assert.strictEqual(ptNoteOrNull("   "), null);
});

test("ATN-15 a bell link opens a request on the tab for its current status, so an item followed after it was handled still shows", () => {
  assert.strictEqual(ptFilterFor(req({ status: "pending" })), "pending");
  assert.strictEqual(ptFilterFor(req({ status: "scheduled" })), "scheduled");
  assert.strictEqual(ptFilterFor(req({ status: "cancelled_before_scheduled" })), "cancelled");
  assert.strictEqual(ptFilterFor(req({ status: "cancelled_after_scheduled" })), "cancelled");
  assert.strictEqual(ptFilterFor(req({ status: "attended" })), "attended");
});
