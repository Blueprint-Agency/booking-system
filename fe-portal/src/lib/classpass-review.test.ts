import test from "node:test";
import assert from "node:assert/strict";
import {
  canBook,
  canCreateClass,
  classChoices,
  createClassHref,
  classSearchWindow,
  mappedSummary,
  pickClassPlace,
  restoredSummary,
  reviewNextStep,
  reviewReasonLabel,
  reviewWhatLine,
  unmappedLocations,
  type ClassPassReviewItem,
} from "./classpass-review";
import type { ApiScheduleEntry } from "./use-schedule";

const item: ClassPassReviewItem = {
  id: "i1",
  kind: "booking",
  received_at: "2026-09-10T02:00:00Z",
  subject: "ClassPass user reservation",
  outcome: "review",
  reason: "no_class",
  reservation_id: "76ada2434e044c31b181fa605321a07f",
  class_name: "Yoga Stretch",
  location_name: "Northwind - Harbour",
  mapped_location: null,
  starts_at: "2026-09-18T05:30:00Z",
  member_name: "Placeholder Member",
  member_email: "member@example.test",
  text: null,
  html: "<p>…</p>",
  booking_id: null,
  resolved_at: null,
  resolved_by_staff_id: null,
};

function entry(id: string, startsAt: string, extra: Partial<ApiScheduleEntry> = {}): ApiScheduleEntry {
  return {
    kind: "class",
    id,
    workshop_id: null,
    label: "Yoga Stretch",
    subtitle: null,
    class_type_id: null,
    main_instructor_id: null,
    supporting_instructor_ids: [],
    instructor_ids: [],
    location_id: null,
    room_id: null,
    starts_at: startsAt,
    ends_at: startsAt,
    capacity: 10,
    booked_count: 0,
    event_state: "scheduled",
    day_index: null,
    day_count: null,
    series_id: null,
    ...extra,
  };
}

test("each review reason reads as words, and an unknown one as For review", () => {
  assert.equal(reviewReasonLabel("unmapped_location"), "Location not mapped");
  assert.equal(reviewReasonLabel("unparsed"), "Couldn’t read the email");
  assert.equal(reviewReasonLabel(null), "For review");
});

test("an item can be booked only when its email named the reservation and the member", () => {
  assert.equal(canBook(item), true);
  assert.equal(canBook({ ...item, reservation_id: null }), false);
  assert.equal(canBook({ ...item, member_email: null }), false);
});

test("CPS-94 an item missing only its time, class or location can be booked: the picked class gives those", () => {
  assert.equal(canBook({ ...item, reason: "unparsed", outcome: "unparsed", starts_at: null, class_name: null, location_name: null }), true);
  assert.equal(canBook({ ...item, reason: "import_off" }), true);
});

test("CPS-95 an item for a removed member, or a cancellation, offers no booking", () => {
  assert.equal(canBook({ ...item, reason: "client_deleted" }), false);
  assert.equal(canBook({ ...item, kind: "cancellation", reason: "import_off" }), false);
});

test("CPS-117 each review row leads with the one action that fixes it, and says what to do without giving the reason again", () => {
  const step = (over: Partial<ClassPassReviewItem>) => reviewNextStep({ ...item, ...over });
  assert.deepEqual(step({ reason: "unmapped_location" }), {
    hint: "Choose which of your locations “Northwind - Harbour” is.",
    primary: "map",
  });
  const said = (text: string) => text.toLowerCase().replace(/[^a-z ’]/g, "");
  for (const reason of ["unparsed", "unmapped_location", "no_class", "ambiguous_class", "class_cancelled", "client_deleted", "already_booked", "import_off", "import_error"] as const) {
    for (const over of [{}, { location_name: null }, { starts_at: null }, { member_email: null }]) {
      const { hint } = step({ reason, ...over });
      assert.ok(!said(hint).includes(said(reviewReasonLabel(reason))), `${reason}: "${hint}"`);
    }
  }
  assert.equal(step({ reason: "unmapped_location", location_name: null }).primary, "book");
  // No class at that time leads with Create class (CPS-142).
  assert.equal(step({ reason: "no_class" }).primary, "create");
  assert.equal(step({ reason: "ambiguous_class" }).primary, "book");
  assert.equal(step({ reason: "import_off" }).primary, "book");
  // Nothing to book: a repeat, a removed member, a cancellation, or an email naming no member.
  assert.equal(step({ reason: "already_booked" }).primary, "dismiss");
  assert.equal(step({ reason: "client_deleted" }).primary, "dismiss");
  assert.equal(step({ kind: "cancellation", reason: "import_off" }).primary, "dismiss");
  assert.equal(step({ reason: "unparsed", member_email: null }).primary, "dismiss");
});

test("CPS-117 Pick class is on the row when that is the advice, in the details when something else is, and nowhere only when there is nothing to book", () => {
  const place = (over: Partial<ClassPassReviewItem>) => pickClassPlace({ ...item, ...over });
  for (const reason of ["already_booked", "unmapped_location", "no_class"] as const) {
    assert.equal(place({ reason }), "details", reason);
  }
  for (const reason of ["ambiguous_class", "class_cancelled", "import_off", "import_error", "unparsed"] as const) {
    assert.equal(place({ reason }), "row", reason);
  }
  // Nothing to map, or no time to create a class at: picking one is the advice.
  assert.equal(place({ reason: "unmapped_location", location_name: null }), "row");
  assert.equal(place({ reason: "no_class", starts_at: null }), "row");
  assert.equal(place({ reason: "client_deleted" }), null);
  assert.equal(place({ kind: "cancellation", reason: "import_off" }), null);
  assert.equal(place({ reason: "already_booked", member_email: null }), null);
});

test("CPS-141 a review row names the class, its time and its location: the mapped Location, else ClassPass's name", () => {
  const when = (iso: string) => `at ${iso}`;
  assert.equal(reviewWhatLine(item, when), "Yoga Stretch, at 2026-09-18T05:30:00Z, Northwind - Harbour");
  assert.equal(
    reviewWhatLine({ ...item, mapped_location: { id: "loc-1", name: "Harbour" } }, when),
    "Yoga Stretch, at 2026-09-18T05:30:00Z, Harbour",
  );
  assert.equal(reviewWhatLine({ ...item, location_name: null, starts_at: null }, when), "Yoga Stretch");
});

test("CPS-142 a booking with no class at that time leads with Create class, and falls back to picking one without a time", () => {
  assert.deepEqual(reviewNextStep(item), {
    hint: "Create it, or pick another class.",
    primary: "create",
  });
  assert.equal(canCreateClass(item), true);
  assert.equal(reviewNextStep({ ...item, starts_at: null }).primary, "book");
  assert.equal(canCreateClass({ ...item, starts_at: null }), false);
  // Nothing to book, so nothing to create a class for.
  assert.equal(reviewNextStep({ ...item, member_email: null }).primary, "dismiss");
});

test("CPS-143 Create class opens the new-class form on the booking's day and time on the studio's clock, an hour long, with its location and class name", () => {
  const href = createClassHref({ ...item, mapped_location: { id: "loc-1", name: "Harbour" } }, "Asia/Singapore");
  assert.ok(href);
  const url = new URL(href, "https://portal.example.test");
  assert.equal(url.pathname, "/admin/schedule/new/class");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    date: "2026-09-18",
    start: "13:30",
    end: "14:30",
    location: "loc-1",
    class_type: "Yoga Stretch",
    from: "classpass",
  });
  // Unmapped: no location. Late in the day: it ends at 23:59, not past midnight.
  const late = new URL(
    createClassHref({ ...item, starts_at: "2026-09-18T15:30:00Z" }, "Asia/Singapore")!,
    "https://portal.example.test",
  );
  assert.equal(late.searchParams.get("location"), null);
  assert.equal(late.searchParams.get("start"), "23:30");
  assert.equal(late.searchParams.get("end"), "23:59");
  assert.equal(createClassHref({ ...item, starts_at: null }, "Asia/Singapore"), null);
});

test("an item kept while the import was off, or whose placing failed, reads as words", () => {
  assert.equal(reviewReasonLabel("import_off"), "Arrived while the import was off");
  assert.equal(reviewReasonLabel("import_error"), "Couldn’t be imported");
});

test("the class picker looks a day around the email's time, or its arrival when it has none", () => {
  assert.deepEqual(classSearchWindow(item), { from: "2026-09-17T17:30:00.000Z", to: "2026-09-18T17:30:00.000Z" });
  assert.deepEqual(classSearchWindow({ ...item, starts_at: null }), {
    from: "2026-09-09T14:00:00.000Z",
    to: "2026-09-10T14:00:00.000Z",
  });
});

test("the class picker offers live classes only, nearest the email's time first", () => {
  const choices = classChoices(
    [
      entry("far", "2026-09-18T01:00:00Z"),
      entry("near", "2026-09-18T05:45:00Z"),
      entry("gone", "2026-09-18T05:30:00Z", { event_state: "cancelled" }),
      entry("pt", "2026-09-18T05:30:00Z", { kind: "pt" }),
    ],
    item,
  );
  assert.deepEqual(
    choices.map((c) => c.id),
    ["near", "far"],
  );
});

test("mapping a location from a review item says how many it imported and how many are still open", () => {
  const done = { ...item, outcome: "imported" as const, resolved_at: "2026-09-10T03:00:00Z" };
  assert.equal(mappedSummary([done]), "Location mapped. 1 booking imported.");
  assert.equal(mappedSummary([done, done, item]), "Location mapped. 2 bookings imported, 1 still for review.");
  // Closed because the member had cancelled on ClassPass: not imported, and not still open.
  const cancelled = { ...done, outcome: "noop" as const };
  assert.equal(mappedSummary([done, cancelled]), "Location mapped. 1 booking imported.");
});

test("CPS-161 restoring a dismissed item says what became of it: back for review, booked, waitlisted, or already dealt with", () => {
  assert.equal(restoredSummary(item), "Back in Needs review.");
  const closed = (outcome: ClassPassReviewItem["outcome"]) =>
    restoredSummary({ ...item, outcome, resolved_at: "2026-09-10T03:00:00Z" });
  assert.equal(closed("imported"), "Restored and booked onto its class.");
  assert.equal(closed("waitlisted"), "Restored. The class is full, so they’re on its waitlist.");
  assert.equal(closed("noop"), "This reservation has already been dealt with.");
});

test("CPS-110 the setup guide lists each unmapped ClassPass location name once, with how many items wait on it", () => {
  const unmapped = (id: string, location_name: string | null): ClassPassReviewItem => ({
    ...item,
    id,
    reason: "unmapped_location",
    location_name,
  });
  assert.deepEqual(
    unmappedLocations([
      unmapped("a", "Northwind - Harbour"),
      { ...item, id: "b" },
      unmapped("c", "northwind  -  harbour"),
      unmapped("d", "Northwind - Annex"),
      unmapped("e", null),
    ]),
    [
      { name: "Northwind - Harbour", itemId: "a", count: 2 },
      { name: "Northwind - Annex", itemId: "d", count: 1 },
    ],
  );
});
