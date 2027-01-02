import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingKey, bookingOutcome, bookingWhen, findBooking, paidWith, type AnyBooking } from "./customer-bookings";

const booking = { kind: "class", source: "direct", package_name: "Bundle of 20", credits_used: 1 } as const;

test("CUS-61 a booking says what paid for it and how much of it: credits, sessions, a plan's name, or ClassPass", () => {
  assert.equal(paidWith(booking), "Bundle of 20, 1 credit");
  assert.equal(paidWith({ ...booking, credits_used: 2 }), "Bundle of 20, 2 credits");
  assert.equal(paidWith({ ...booking, kind: "pt", package_name: "Private 5" }), "Private 5, 1 session");
  for (const credits_used of [0, null]) assert.equal(paidWith({ ...booking, package_name: "Unlimited", credits_used }), "Unlimited");
  assert.equal(paidWith({ ...booking, source: "classpass", package_name: null }), "ClassPass");
  assert.equal(paidWith({ ...booking, package_name: null }), null, "a workshop, or an imported one with nothing recorded");
});

test("CUS-61 what has been held reads Attended, No-show or Not marked", () => {
  assert.equal(bookingOutcome({ state: "confirmed", check_in_state: "attended" }), "attended");
  assert.equal(bookingOutcome({ state: "no_show", check_in_state: "pending" }), "noShow");
  assert.equal(bookingOutcome({ state: "confirmed", check_in_state: "no_show" }), "noShow");
  assert.equal(bookingOutcome({ state: "confirmed", check_in_state: "pending" }), "notMarked");
});

test("CUS-61 a booking's time is on the studio's clock, and a request that never had one says so", () => {
  assert.equal(bookingWhen("Asia/Singapore", { starts_at: "2027-01-04T23:00:00.000Z" }), "Tue 5 Jan 2027, 7:00am");
  assert.equal(bookingWhen("Asia/Singapore", { starts_at: null }), "Not scheduled");
});

test("CUS-61 an open booking is found again after it is cancelled, and a withdrawn request by its own id", () => {
  const b = (over: object) => over as AnyBooking;
  const upcoming = b({ booking_id: "b1" });
  const cancelled = b({ booking_id: "b1", pt_request_id: null, outcome_line: "Credit returned" });
  const request = b({ booking_id: null, pt_request_id: "r1", outcome_line: "Nothing to return" });
  const lists = (over: object) =>
    ({ upcoming_bookings: [], past_bookings: [], cancelled_bookings: [request], ...over }) as Parameters<typeof findBooking>[0];

  assert.equal(bookingKey(request), "r1");
  assert.deepEqual(findBooking(lists({ upcoming_bookings: [upcoming] }), "b1"), { booking: upcoming, upcoming: true });
  assert.deepEqual(findBooking(lists({ cancelled_bookings: [cancelled] }), "b1"), { booking: cancelled, upcoming: false });
  assert.deepEqual(findBooking(lists({}), "r1"), { booking: request, upcoming: false });
  assert.equal(findBooking(lists({}), "b9"), null);
});
