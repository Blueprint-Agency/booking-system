import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api";
import {
  awayOverDays,
  clashingSessions,
  heldSessionLine,
  instructorOptionLabel,
  supportingDocumentAction,
  type LeaveStatus,
  type LeaveType,
} from "./leave";

const request = (type: LeaveType, status: LeaveStatus, has_supporting_document = false) => ({
  type,
  status,
  has_supporting_document,
});

test("LEV-153 a refused leave request names every session in the way, with its day and time on the studio's clock", () => {
  const sessions = [
    { id: "c1", title: "Vinyasa", starts_at: "2027-01-05T11:00:00.000Z" },
    { id: "p1", title: "Private session", starts_at: "2027-01-06T01:30:00.000Z" },
  ];
  const refused = new ApiError(409, { error: "leave_clash", message: "…", sessions });
  assert.deepEqual(
    clashingSessions(refused).map((s) => heldSessionLine("Asia/Singapore", s)),
    ["Vinyasa, Tue 5 Jan, 7:00pm", "Private session, Wed 6 Jan, 9:30am"],
  );
  assert.deepEqual(clashingSessions(new ApiError(409, { error: "leave_conflict" })), []);
  assert.deepEqual(clashingSessions(new Error("offline")), []);
});

test("LEV-142 Attach document is offered on a pending or approved medical or study request, and on no closed one", () => {
  for (const type of ["medical", "study"] as const) {
    for (const status of ["pending", "approved"] as const) {
      assert.equal(supportingDocumentAction(request(type, status)), "attach", `${type} ${status}`);
    }
    for (const status of ["rejected", "withdrawn", "cancelled", "revoked"] as const) {
      assert.equal(supportingDocumentAction(request(type, status)), null, `${type} ${status}`);
    }
  }
});

test("LEV-142 a document already attached can still be opened, whatever the request's status", () => {
  const statuses = ["pending", "approved", "rejected", "withdrawn", "cancelled", "revoked"] as const;
  for (const status of statuses) {
    assert.equal(supportingDocumentAction(request("medical", status, true)), "open", status);
  }
});

test("LEV-142 annual leave offers no document at all", () => {
  assert.equal(supportingDocumentAction(request("annual", "pending")), null);
  assert.equal(supportingDocumentAction(request("annual", "approved")), null);
});

test("ADM-09 an instructor picker whose leave read failed says leave was not checked, and never reads as nobody being away", () => {
  assert.equal(instructorOptionLabel("Mei", undefined, true), "Mei — leave not checked");
  assert.equal(instructorOptionLabel("Mei", undefined, false), "Mei");
});

test("LEV-161 the workshop picker greys whoever is away for any of its days, and only labels a half day a class time leaves free", () => {
  const entry = (id: string, start_date: string, end_date: string, half_day: "none" | "morning" | "afternoon" = "none") => ({
    staff: { id },
    start_date,
    end_date,
    half_day,
  });
  const days = [
    { date: "2027-01-04", startTime: "10:00" },
    { date: "2027-01-06", startTime: "10:00" },
    { date: "", startTime: "" },
  ];
  const away = awayOverDays(
    [
      entry("second-day", "2027-01-06", "2027-01-08"),
      entry("between", "2027-01-05", "2027-01-05"),
      entry("morning", "2027-01-04", "2027-01-04", "morning"),
      entry("afternoon", "2027-01-04", "2027-01-04", "afternoon"),
      entry("both", "2027-01-04", "2027-01-04", "morning"),
      entry("both", "2027-01-06", "2027-01-06", "afternoon"),
    ],
    days,
  );
  assert.deepEqual(Object.fromEntries(away), {
    "second-day": "none",
    morning: "none",
    afternoon: "afternoon",
    both: "none",
  });
  assert.equal(awayOverDays([entry("x", "2027-01-04", "2027-01-04")], []).size, 0);
});

test("ADM-09 an instructor who is known to be away is labelled so, checked or not", () => {
  assert.equal(instructorOptionLabel("Mei", "none", false), "Mei — On leave");
  assert.equal(instructorOptionLabel("Mei", "morning", false), "Mei — On leave (AM)");
  assert.equal(instructorOptionLabel("Mei", "afternoon", true), "Mei — On leave (PM)");
});
