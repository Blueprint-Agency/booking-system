import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, type Api } from "./api";
import {
  decidesNoShows,
  markNoShow,
  markRefusal,
  markedStates,
  noShowConfirmCopy,
  offersNoShow,
  undoMark,
} from "./attendance";

const START = "2031-05-01T10:00:00.000Z";
const at = (iso: string) => new Date(iso);

test("CHK-34 No-show is offered on an undecided row from the session's start: to an Admin on a class or a private session, to an Instructor on a class alone", () => {
  const pending = { check_in_state: "pending" } as const;
  for (const [audience, kind] of [["admin", "class"], ["admin", "pt"], ["instructor", "class"]] as const) {
    assert.equal(offersNoShow(audience, pending, START, at("2031-05-01T09:59:59.999Z"), kind), false);
    assert.equal(offersNoShow(audience, pending, START, at(START), kind), true);
    assert.equal(offersNoShow(audience, pending, START, at("2031-05-03T10:00:00.000Z"), kind), true, "after it has ended too");
    for (const check_in_state of ["attended", "no_show", "n_a"] as const) {
      assert.equal(offersNoShow(audience, { check_in_state }, START, at("2031-05-01T11:00:00.000Z"), kind), false);
    }
  }
  assert.equal(offersNoShow("instructor", pending, START, at("2031-05-01T11:00:00.000Z"), "pt"), false);
  assert.equal(decidesNoShows("instructor", "class"), true, "and so its undo");
  assert.equal(decidesNoShows("instructor", "pt"), false);
});

test("CHK-34 a mark and its undo move the booking's state and its check-in state together", () => {
  assert.deepEqual(markedStates("no_show"), { state: "no_show", check_in_state: "no_show" });
  assert.deepEqual(markedStates("pending"), { state: "confirmed", check_in_state: "pending" });
  assert.deepEqual(markedStates("attended"), { state: "confirmed", check_in_state: "attended" });
});

test("CHK-34 the confirmation says the credit stays spent and that it can be undone", () => {
  const copy = noShowConfirmCopy("Ada");
  assert.equal(copy.title, "Mark Ada as a no-show?");
  assert.match(copy.body, /stays spent/);
  assert.match(copy.body, /undo/);
});

test("CHK-34 marking and undoing call the backend's own routes", async () => {
  const calls: unknown[] = [];
  const api = { post: async (path: string, body?: unknown) => void calls.push([path, body]) } as unknown as Api;
  await markNoShow(api, "admin", "b1");
  await markNoShow(api, "instructor", "b2");
  await undoMark(api, "admin", "b1");
  await undoMark(api, "instructor", "b2");
  assert.deepEqual(calls, [
    ["/portal/admin/bookings/b1/no-show", undefined],
    ["/portal/instructor/bookings/b2/no-show", undefined],
    ["/portal/admin/check-in/manual", { booking_id: "b1", attended: false }],
    ["/portal/instructor/check-in/manual", { booking_id: "b2", attended: false }],
  ]);
});

test("a refused mark says why", () => {
  const refused = (error: string) => markRefusal(new ApiError(409, { error }, "/x"));
  assert.equal(refused("booking_attended"), "They're checked in. Undo their check-in first.");
  assert.equal(refused("not_confirmed"), "This booking was already cancelled or marked a no-show.");
  assert.equal(refused("session_not_started"), "This hasn't started yet. A no-show can be marked once it has.");
  assert.equal(markRefusal(new TypeError("fetch failed")), "Couldn't save that — check the connection.");
});
