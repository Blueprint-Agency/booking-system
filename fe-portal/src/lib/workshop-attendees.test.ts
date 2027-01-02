import test from "node:test";
import assert from "node:assert";
import { STATUS } from "./status";
import { attendeeLine, purchasedOn, ticketsDiffer, type WorkshopAttendee } from "./workshop-attendees";

const person = (over: Partial<WorkshopAttendee> = {}): WorkshopAttendee => ({
  client: { id: "c1", name: "Ana", photo_url: null },
  ticket: "Full pass",
  payment: "paid",
  has_place: true,
  purchased_at: "2026-05-09T02:00:00.000Z",
  ...over,
});

const unpaid = person({ payment: "unpaid", has_place: false });
const refunded = person({ payment: "refunded", has_place: false });
// The workshop was cancelled and nobody has refunded them yet.
const cancelled = person({ has_place: false });

test("WSP-53 each person on a workshop's list reads Paid, Free, Unpaid or Refunded, their ticket where tickets differ, and why one holds no place", () => {
  const reads = (a: WorkshopAttendee) => [attendeeLine(a, true), STATUS[a.payment].label];
  assert.deepStrictEqual(reads(person()), ["Full pass", "Paid"]);
  assert.deepStrictEqual(reads(person({ payment: "free" })), ["Full pass", "Free"]);
  assert.deepStrictEqual(reads(unpaid), ["Full pass, no place until paid", "Unpaid"]);
  assert.deepStrictEqual(reads(refunded), ["Full pass, place cancelled", "Refunded"]);
  assert.deepStrictEqual(reads(cancelled), ["Full pass, place cancelled", "Paid"]);
  assert.strictEqual(attendeeLine(person({ ticket: null }), true), "Ticket type removed");
});

test("WSP-53 where everyone holds the same ticket it is not said, but why one holds no place still is", () => {
  assert.strictEqual(ticketsDiffer([]), false);
  assert.strictEqual(ticketsDiffer([person(), unpaid]), false);
  assert.strictEqual(ticketsDiffer([person(), person({ ticket: "Single" })]), true);
  assert.strictEqual(ticketsDiffer([person(), person({ ticket: null })]), true);

  assert.strictEqual(attendeeLine(person(), false), "");
  assert.strictEqual(attendeeLine(unpaid, false), "no place until paid");
  assert.strictEqual(attendeeLine(refunded, false), "place cancelled");
  assert.strictEqual(attendeeLine(cancelled, false), "place cancelled");
});

test("WSP-53 the purchase date is the day it was at the studio, and a dash when the backend sends none", () => {
  assert.strictEqual(purchasedOn("Asia/Singapore", person()), "9 May 2026");
  const late = person({ purchased_at: "2026-05-09T17:30:00.000Z" });
  assert.strictEqual(purchasedOn("Asia/Singapore", late), "10 May 2026");
  assert.strictEqual(purchasedOn("Europe/London", late), "9 May 2026");
  assert.strictEqual(purchasedOn("Asia/Singapore", person({ purchased_at: undefined })), "–");
  assert.strictEqual(purchasedOn("Asia/Singapore", person({ purchased_at: null })), "–");
});
