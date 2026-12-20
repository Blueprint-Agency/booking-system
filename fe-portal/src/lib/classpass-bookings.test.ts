import test from "node:test";
import assert from "node:assert/strict";
import { bookingStatus, groupByDay, isNew, type ClassPassBooking } from "./classpass-bookings";

const NOW = Date.parse("2026-12-20T02:00:00Z"); // 10:00 on the 20th in Singapore
const TZ = "Asia/Singapore";

const booking = (over: Partial<ClassPassBooking> & { starts_at?: string } = {}): ClassPassBooking => {
  const startsAt = over.starts_at ?? "2026-12-20T10:00:00Z";
  return {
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
