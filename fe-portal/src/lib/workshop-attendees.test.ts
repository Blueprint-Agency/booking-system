import test from "node:test";
import assert from "node:assert";
import { STATUS } from "./status";
import { attendeeLine, type WorkshopAttendee } from "./workshop-attendees";

const person = (over: Partial<WorkshopAttendee> = {}): WorkshopAttendee => ({
  client: { id: "c1", name: "Ana", photo_url: null },
  ticket: "Full pass",
  payment: "paid",
  has_place: true,
  ...over,
});

test("WSP-53 each person on a workshop's list reads their ticket and Paid, Free, Unpaid or Refunded, and why one holds no place", () => {
  const reads = (a: WorkshopAttendee) => [attendeeLine(a), STATUS[a.payment].label];
  assert.deepStrictEqual(reads(person()), ["Full pass", "Paid"]);
  assert.deepStrictEqual(reads(person({ payment: "free" })), ["Full pass", "Free"]);
  assert.deepStrictEqual(reads(person({ payment: "unpaid", has_place: false })), ["Full pass, no place until paid", "Unpaid"]);
  assert.deepStrictEqual(reads(person({ payment: "refunded", has_place: false })), ["Full pass, place cancelled", "Refunded"]);
  // The workshop was cancelled and nobody has refunded them yet.
  assert.deepStrictEqual(reads(person({ has_place: false })), ["Full pass, place cancelled", "Paid"]);
});
