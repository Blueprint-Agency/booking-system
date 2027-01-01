import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingItems, mayCancelPt, openingPhase, ptStanding, sessionsOnDay, sortForPhase, type BookingSources } from "./my-bookings.ts";

const SG = "Asia/Singapore";
const SYDNEY = "Australia/Sydney";

const NOW = Date.parse("2026-09-27T10:00:00+08:00");
const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString();

const empty: BookingSources = { upcoming: [], past: [], cancelled: [], pt: [], workshops: [], corporate: [] };

// Only the fields the placing reads; the rest of each wire shape is irrelevant here.
const cls = (id: string, start: number, end: number, state = "confirmed") =>
  ({ booking_id: id, starts_at: at(start), ends_at: at(end), state }) as never;
const pt = (id: string, status: string, session?: [number, number]) =>
  ({
    id,
    status,
    slots: [{ proposed_date: "2026-09-30", start_time: "18:30", end_time: null }],
    created_at: at(-48),
    session: session ? { starts_at: at(session[0]), ends_at: at(session[1]), instructor_name: null, room_name: null } : null,
  }) as never;

const phases = (src: Partial<BookingSources>) =>
  Object.fromEntries(bookingItems({ ...empty, ...src }, NOW, SG).map((i) => [i.key, i.phase]));

test("a class is upcoming until it starts, ongoing while it runs, past once it ends", () => {
  assert.deepEqual(
    phases({ upcoming: [cls("a", 2, 3)], past: [cls("b", -0.5, 0.5), cls("c", -3, -2)] }),
    { "class:a": "upcoming", "class:b": "ongoing", "class:c": "past" },
  );
});

test("ACC-67 My bookings opens on Ongoing while something is running, else on Upcoming", () => {
  const opens = (src: Partial<BookingSources>) => openingPhase(bookingItems({ ...empty, ...src }, NOW, SG));
  assert.equal(opens({ upcoming: [cls("a", 2, 3)], past: [cls("b", -0.5, 0.5)] }), "ongoing");
  assert.equal(opens({ upcoming: [cls("a", 2, 3)], past: [cls("c", -3, -2)] }), "upcoming");
  assert.equal(opens({}), "upcoming");
});

// A cancelled class is on Cancelled from the moment it is cancelled,
// whatever its time — never Upcoming, Ongoing or Past.
test("ACC-32 a cancelled class is on Cancelled whether it is still to come, running or over", () => {
  const gone = (id: string, start: number, cancelledAt: number) =>
    ({ ...(cls(id, start, start + 1, "cancelled") as object), cancelled_at: at(cancelledAt) }) as never;
  assert.deepEqual(
    phases({ cancelled: [gone("soon", 1, -0.1), gone("now", -0.5, -2), gone("old", -30, -40)] }),
    { "class:soon": "cancelled", "class:now": "cancelled", "class:old": "cancelled" },
  );
});

test("ACC-32 Cancelled lists the newest cancellation first, whatever the class time", () => {
  const gone = (id: string, start: number, cancelledAt: number) =>
    ({ ...(cls(id, start, start + 1, "cancelled") as object), cancelled_at: at(cancelledAt) }) as never;
  const items = bookingItems({ ...empty, cancelled: [gone("later-class", 48, -5), gone("earlier-class", 2, -1)] }, NOW, SG);
  assert.deepEqual(sortForPhase(items, "cancelled").map((i) => i.key), ["class:earlier-class", "class:later-class"]);
});

// A cancelled or expired PT request is on Cancelled, not Past;
// what was held — attended, or a no-show staff marked — stays on Past.
test("ACC-34 a pending PT request is upcoming; a scheduled one follows its session; a held one is past; a cancelled or expired one is on Cancelled", () => {
  const noShow = { ...(pt("n", "attended", [-50, -49]) as object), booking: { check_in_state: "no_show" } } as never;
  assert.deepEqual(
    phases({
      pt: [
        pt("p", "pending"),
        pt("s", "scheduled", [24, 25]),
        pt("r", "scheduled", [-0.5, 0.5]),
        pt("x", "cancelled_before_scheduled"),
        pt("y", "cancelled_after_scheduled", [30, 31]),
        pt("d", "attended", [-30, -29]),
        noShow,
      ],
    }),
    {
      "pt:p": "upcoming",
      "pt:s": "upcoming",
      "pt:r": "ongoing",
      "pt:x": "cancelled",
      "pt:y": "cancelled",
      "pt:d": "past",
      "pt:n": "past",
    },
  );
});

// A held private session reads by the member's own check-in, as a class
// does — the request turns `attended` when its session ends, ticked or not.
test("ACC-39 a held private session reads Attended only when ticked, No-show only when staff marked it, and nothing when never ticked", () => {
  const held = (check_in_state: string) =>
    ({ ...(pt("h", "attended", [-30, -29]) as object), booking: { check_in_state } }) as never;
  assert.equal(ptStanding(held("attended")), "attended");
  assert.equal(ptStanding(held("no_show")), "no_show");
  assert.equal(ptStanding(held("pending")), null);
  assert.equal(ptStanding(pt("h", "attended", [-30, -29])), null, "no booking of theirs to read");
  assert.equal(ptStanding(pt("p", "pending")), "pending");
  assert.equal(ptStanding(pt("s", "scheduled", [24, 25])), "confirmed");
  assert.equal(ptStanding(pt("x", "cancelled_before_scheduled")), "cancelled");
  assert.equal(ptStanding({ ...(pt("e", "cancelled_before_scheduled") as object), expired: true } as never), "expired");
});

test("ACC-39 a private session marked before it ends reads Attended or No-show at once, not Booked", () => {
  const running = (check_in_state: string) =>
    ({ ...(pt("r", "scheduled", [-0.5, 0.5]) as object), booking: { check_in_state } }) as never;
  assert.equal(ptStanding(running("attended")), "attended");
  assert.equal(ptStanding(running("no_show")), "no_show");
  assert.equal(ptStanding(running("pending")), "confirmed");
});

test("PT-210 Cancel is offered on a private session where the server says it is the member's to cancel, and by role where an older server does not say", () => {
  assert.equal(mayCancelPt({ status: "scheduled", role: "partner", can_cancel: true }), true, "their own paid seat");
  assert.equal(mayCancelPt({ status: "scheduled", role: "partner", can_cancel: false }), false);
  assert.equal(mayCancelPt({ status: "scheduled", role: "requester", can_cancel: true }), true);
  assert.equal(mayCancelPt({ status: "attended", role: "requester", can_cancel: false }), false);
  // An older server.
  assert.equal(mayCancelPt({ status: "pending", role: "requester" }), true);
  assert.equal(mayCancelPt({ status: "scheduled" }), true);
  assert.equal(mayCancelPt({ status: "scheduled", role: "partner" }), false);
  assert.equal(mayCancelPt({ status: "cancelled_after_scheduled", role: "requester" }), false);
});

// A cancelled workshop is on Cancelled, not Past.
test("ACC-34 a workshop with no dates yet is upcoming; a cancelled one is on Cancelled, whatever its dates", () => {
  const w = (id: string, state: string, start: number | null, end: number | null) =>
    ({ id, state, booked_at: at(-100), starts_at: start == null ? null : at(start), ends_at: end == null ? null : at(end) }) as never;
  assert.deepEqual(
    phases({
      workshops: [
        w("t", "confirmed", null, null),
        w("c", "cancelled", 5, 6),
        w("o", "cancelled", -30, -29),
        w("n", "confirmed", -1, 30),
      ],
    }),
    { "workshop:t": "upcoming", "workshop:c": "cancelled", "workshop:o": "cancelled", "workshop:n": "ongoing" },
  );
});

test("ACC-34 a corporate request waiting to be scheduled is upcoming; a done one past; a cancelled one on Cancelled", () => {
  const r = (id: string, status: string) => ({ id, status, created_at: at(-10), session: null }) as never;
  assert.deepEqual(phases({ corporate: [r("p", "pending"), r("d", "attended"), r("c", "cancelled")] }), {
    "corporate:p": "upcoming",
    "corporate:d": "past",
    "corporate:c": "cancelled",
  });
});

test("ACC-34 every kind's cancellation sorts on Cancelled by when it was cancelled, newest first", () => {
  const items = bookingItems(
    {
      ...empty,
      cancelled: [{ ...(cls("c", 48, 49, "cancelled") as object), cancelled_at: at(-4) } as never],
      pt: [{ ...(pt("p", "cancelled_after_scheduled", [72, 73]) as object), cancelled_at: at(-1) } as never],
      workshops: [
        { id: "w", state: "cancelled", booked_at: at(-100), starts_at: at(2), ends_at: at(3), cancelled_at: at(-3) } as never,
      ],
      corporate: [{ id: "k", status: "cancelled", created_at: at(-200), session: null, cancelled_at: at(-2) } as never],
    },
    NOW,
    SG,
  );
  assert.deepEqual(
    sortForPhase(items, "cancelled").map((i) => i.key),
    ["pt:p", "corporate:k", "workshop:w", "class:c"],
  );
});

test("a day's sessions are the ones its tile counted: attended, or booked and not checked in, earliest first", () => {
  const checkedIn = (c: unknown, state: string) => ({ ...(c as object), check_in_state: state }) as never;
  const items = bookingItems(
    {
      ...empty,
      upcoming: [cls("later", 3, 4), cls("tomorrow", 15, 16)],
      past: [
        checkedIn(cls("morning", -2, -1), "attended"),
        // Ran, but never ticked: still booked, so the tile counted it.
        checkedIn(cls("unticked", -3, -2), "pending"),
        checkedIn(cls("n", -2, -1), "no_show"),
      ],
      // Cancelled, today and still to come: neither attended nor booked.
      cancelled: [
        { ...(cls("gone", -4, -3, "cancelled") as object), cancelled_at: at(-5) } as never,
        { ...(cls("dropped-later", 2, 3, "cancelled") as object), cancelled_at: at(-1) } as never,
      ],
      pt: [
        pt("done", "attended", [-6, -5]),
        // Left scheduled after it ran: never ticked, so still booked.
        pt("stale", "scheduled", [-8, -7]),
        pt("next", "scheduled", [6, 7]),
        pt("asked", "pending"),
        pt("dropped", "cancelled_after_scheduled", [5, 6]),
        // Marked a no-show: neither, whether the request still reads scheduled or has turned attended.
        { ...(pt("missed", "scheduled", [-4, -3]) as object), booking: { check_in_state: "no_show" } } as never,
        { ...(pt("swept", "attended", [-5, -4]) as object), booking: { check_in_state: "no_show" } } as never,
      ],
      workshops: [{ id: "w", state: "confirmed", booked_at: at(-100), starts_at: at(1), ends_at: at(2) } as never],
    },
    NOW,
    SG,
  );
  assert.deepEqual(
    sessionsOnDay(items, "2026-09-27", SG).map((i) => i.key),
    ["pt:stale", "pt:done", "class:unticked", "class:morning", "class:later", "pt:next"],
  );
  // 01:00 on the 28th in Singapore, still the 27th in UTC.
  assert.deepEqual(sessionsOnDay(items, "2026-09-28", SG).map((i) => i.key), ["class:tomorrow"]);
});

test("TEN-96 a Sydney studio's day holds the sessions that fall on Sydney's calendar day, not Singapore's", () => {
  // 00:30 on 28 September in Sydney (UTC+10) is 22:30 on the 27th in Singapore.
  const lateSingapore = Date.parse("2026-09-27T14:30:00Z");
  const items = bookingItems(
    { ...empty, upcoming: [{ booking_id: "midnight", starts_at: new Date(lateSingapore).toISOString(), ends_at: new Date(lateSingapore + 3_600_000).toISOString(), state: "confirmed" } as never] },
    NOW,
    SYDNEY,
  );
  assert.deepEqual(sessionsOnDay(items, "2026-09-28", SYDNEY).map((i) => i.key), ["class:midnight"]);
  assert.deepEqual(sessionsOnDay(items, "2026-09-27", SYDNEY).map((i) => i.key), []);
  assert.deepEqual(sessionsOnDay(items, "2026-09-27", SG).map((i) => i.key), ["class:midnight"]);
});

test("TEN-97 a private-session request not yet scheduled sits at midday of its first proposed date on the studio's clock", () => {
  const items = bookingItems({ ...empty, pt: [pt("asked", "pending")] }, NOW, SYDNEY);
  // 12:00 on 30 September in Sydney (UTC+10) is 02:00 UTC.
  assert.equal(items[0]!.at, "2026-09-30T02:00:00.000Z");
  assert.equal(bookingItems({ ...empty, pt: [pt("asked", "pending")] }, NOW, SG)[0]!.at, "2026-09-30T04:00:00.000Z");
});

test("coming items run soonest first, past ones most recent first", () => {
  const items = bookingItems({ ...empty, upcoming: [cls("late", 5, 6), cls("soon", 1, 2)], past: [cls("old", -9, -8), cls("new", -3, -2)] }, NOW, SG);
  assert.deepEqual(sortForPhase(items.filter((i) => i.phase === "upcoming"), "upcoming").map((i) => i.key), ["class:soon", "class:late"]);
  assert.deepEqual(sortForPhase(items.filter((i) => i.phase === "past"), "past").map((i) => i.key), ["class:new", "class:old"]);
});
