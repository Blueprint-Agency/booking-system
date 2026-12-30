import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import { assignedSessionHref, assignedSessionLabel, assignedSessionsOf, type AssignedSession } from "./still-assigned";

const session = (kind: AssignedSession["kind"], title: string): AssignedSession => ({
  kind,
  id: "s1",
  title,
  starts_at: "2031-05-01T09:00:00.000Z",
  ends_at: "2031-05-01T10:00:00.000Z",
});

test("STF-12 a refused archive lists each session still to teach, named and linked to its page", () => {
  const sessions = [
    session("class", "Flow basics"),
    session("pt_session", "Private session"),
    session("workshop", "Weekend"),
    session("corporate_session", "Acme team"),
  ];
  assert.deepEqual(assignedSessionsOf(new ApiError(409, { error: "staff_still_assigned", sessions })), sessions);
  assert.deepEqual(sessions.map(assignedSessionLabel), [
    "Class · Flow basics",
    "Private session",
    "Workshop · Weekend",
    "Corporate session · Acme team",
  ]);
  assert.deepEqual(sessions.map(assignedSessionHref), [
    "/admin/schedule/class/s1",
    "/admin/schedule/pt/s1",
    "/admin/schedule/workshop/s1",
    "/admin/schedule/corporate/s1",
  ]);
  assert.equal(assignedSessionsOf(new ApiError(409, { error: "cannot_archive_last_admin" })), null);
  assert.equal(assignedSessionsOf(new TypeError("fetch failed")), null);
});
