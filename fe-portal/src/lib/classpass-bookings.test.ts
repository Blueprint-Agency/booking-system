import test from "node:test";
import assert from "node:assert/strict";
import {
  bookingStatus,
  canRemove,
  groupByDay,
  isNew,
  newBookingIds,
  removeCopy,
  rowKey,
  type ClassPassBooking,
} from "./classpass-bookings";

const NOW = Date.parse("2026-12-20T02:00:00Z"); // 10:00 on the 20th in Singapore
const TZ = "Asia/Singapore";

const booking = (over: Partial<ClassPassBooking> & { starts_at?: string } = {}): ClassPassBooking => {
  const startsAt = over.starts_at ?? "2026-12-20T10:00:00Z";
  return {
    kind: "booking",
    waitlist: null,
    booking_id: Math.random().toString(36).slice(2),
    client: { id: "c1", name: "Placeholder Member", email: "member@example.test" },
    class: {
      id: "k1",
      name: "Yoga Stretch",
      starts_at: startsAt,
      ends_at: new Date(Date.parse(startsAt) + 60 * 60 * 1000).toISOString(),
      location_name: "Harbour",
    },
    state: "confirmed",
    check_in_state: "pending",
    seat: "online",
    booked_at: "2026-12-19T00:00:00Z",
    confirmed_at: null,
    confirmed_by: null,
    ...over,
  };
};

test("CPS-122 a ClassPass booking is New only while live, unconfirmed and on a class that hasn't ended", () => {
  assert.equal(isNew(booking(), NOW), true);
  assert.equal(isNew(booking({ confirmed_at: "2026-12-19T01:00:00Z" }), NOW), false);
  assert.equal(isNew(booking({ state: "cancelled" }), NOW), false);
  assert.equal(isNew(booking({ starts_at: "2026-12-19T10:00:00Z" }), NOW), false, "the class has ended");
});

test("CPS-122 each ClassPass booking row reads its status in words, checked in and cancelled before New", () => {
  assert.deepEqual(bookingStatus(booking(), NOW), { label: "New", tone: "accent" });
  assert.equal(bookingStatus(booking({ confirmed_at: "2026-12-19T01:00:00Z" }), NOW).label, "Confirmed");
  assert.equal(bookingStatus(booking({ state: "cancelled" }), NOW).label, "Cancelled");
  assert.equal(bookingStatus(booking({ check_in_state: "attended" }), NOW).label, "Checked in");
  assert.equal(bookingStatus(booking({ check_in_state: "no_show", starts_at: "2026-12-19T10:00:00Z" }), NOW).label, "No-show");
});

test("CPS-122 the list is grouped by the class's day on the studio's clock, Today and Tomorrow by name", () => {
  const rows = [
    booking({ starts_at: "2026-12-20T10:00:00Z" }), // 18:00 on the 20th
    booking({ starts_at: "2026-12-20T17:00:00Z" }), // 01:00 on the 21st in Singapore, still the 20th in UTC
    booking({ starts_at: "2026-12-22T03:00:00Z" }),
  ];
  const groups = groupByDay(rows, TZ, (iso) => `day of ${iso.slice(0, 10)}`, NOW);
  assert.deepEqual(
    groups.map((g) => [g.label, g.rows.length]),
    [
      ["Today", 1],
      ["Tomorrow", 1],
      ["day of 2026-12-22", 1],
    ],
  );
});

/** A ClassPass member on a full class's waitlist: the entry's id, and none of a booking's fields. */
const waitlisted = (
  status: NonNullable<ClassPassBooking["waitlist"]>["status"],
  position: number | null = null,
): ClassPassBooking =>
  booking({
    kind: "waitlist",
    id: `entry-${status}`,
    booking_id: null,
    state: null,
    check_in_state: null,
    seat: null,
    booked_at: null,
    confirmed_at: null,
    confirmed_by: null,
    waitlist: { status, position },
  });

test("CPS-146 a ClassPass member waitlisted on a full class reads as waitlisted with their place in line, or how their place ended", () => {
  assert.deepEqual(bookingStatus(waitlisted("waiting", 2), NOW), {
    label: "Waitlisted · class full",
    tone: "warning",
    detail: "#2 in line",
  });
  assert.equal(bookingStatus(waitlisted("waiting"), NOW).detail, null);
  assert.equal(bookingStatus(waitlisted("expired"), NOW).label, "Didn’t get a seat");
  assert.equal(bookingStatus(waitlisted("removed"), NOW).label, "Removed from waitlist");
  assert.equal(bookingStatus(waitlisted("withdrawn"), NOW).label, "Cancelled");
});

test("CPS-147 a waitlisted ClassPass member is never New, never counted as new, and keyed apart from bookings", () => {
  const fresh = booking({ booking_id: "b-new" });
  const waiting = waitlisted("waiting", 1);
  assert.equal(isNew(waiting, NOW), false);
  assert.deepEqual(newBookingIds([fresh, waiting, waitlisted("expired")], NOW), ["b-new"]);
  assert.notEqual(rowKey(waiting), rowKey(fresh));
  assert.equal(rowKey(waiting), "waitlist-entry-waiting");
});

test("CPS-148 Remove is offered on a live ClassPass booking on a class that hasn't ended, never on a waitlist row, and reminds staff to cancel in ClassPass", () => {
  assert.equal(canRemove(booking(), NOW), true);
  assert.equal(canRemove(booking({ confirmed_at: "2026-12-19T01:00:00Z" }), NOW), true);
  assert.equal(canRemove(booking({ state: "cancelled" }), NOW), false);
  assert.equal(canRemove(booking({ check_in_state: "attended" }), NOW), false);
  assert.equal(canRemove(booking({ starts_at: "2026-12-19T10:00:00Z" }), NOW), false, "the class has ended");
  assert.equal(canRemove(waitlisted("waiting", 1), NOW), false);
  assert.deepEqual(removeCopy("Yvonne Tan", "Yoga Stretch"), {
    title: "Remove Yvonne Tan from Yoga Stretch?",
    body: "This only removes them here. Cancel the booking in ClassPass too, or they may still turn up.",
    confirm: "Remove",
  });
});
