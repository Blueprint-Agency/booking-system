import test from "node:test";
import assert from "node:assert/strict";
import {
  differencesAt,
  mappableLocations,
  outcomeRows,
  gmailConfirmationHref,
  ROSTER_DIFFERENCE_LABELS,
  setupGuide,
  type ClassPassRosterDifference,
  type ClassPassSetup,
} from "./classpass";

/** A studio that has done nothing yet. */
const NOTHING_DONE: ClassPassSetup = {
  enabled: false,
  gmail_confirmation_received: false,
  gmail_confirmation_at: null,
  first_classpass_email_at: null,
  location_mappings: 0,
  unmapped_location_reviews: 0,
  first_classpass_booking_at: null,
};

const EVERYTHING_DONE: ClassPassSetup = {
  enabled: true,
  gmail_confirmation_received: true,
  gmail_confirmation_at: "2026-10-01T02:00:00Z",
  first_classpass_email_at: "2026-10-02T00:05:00Z",
  location_mappings: 2,
  unmapped_location_reviews: 0,
  first_classpass_booking_at: "2026-10-03T09:00:00Z",
};

const states = (setup: ClassPassSetup) => setupGuide(setup).steps.map((s) => [s.key, s.state]);

test("CPS-109 the setup guide's four steps start with turning the import on as the current one, and the rest still to come", () => {
  const guide = setupGuide(NOTHING_DONE);
  assert.deepEqual(states(NOTHING_DONE), [
    ["enable", "current"],
    ["forwarding", "upcoming"],
    ["filter", "upcoming"],
    ["locations", "upcoming"],
  ]);
  assert.equal(guide.current, "enable");
  assert.equal(guide.complete, false);
  assert.equal(guide.poll, true);
});

test("CPS-109 each step ticks on its own fact, and the current step is the first not yet done", () => {
  assert.deepEqual(states({ ...NOTHING_DONE, enabled: true }), [
    ["enable", "done"],
    ["forwarding", "current"],
    ["filter", "upcoming"],
    ["locations", "upcoming"],
  ]);
  // Gmail's code has arrived and ClassPass's first email too; the import is still off.
  const outOfOrder = {
    ...NOTHING_DONE,
    gmail_confirmation_received: true,
    gmail_confirmation_at: "2026-10-01T02:00:00Z",
    first_classpass_email_at: "2026-10-02T00:05:00Z",
  };
  assert.deepEqual(states(outOfOrder), [
    ["enable", "current"],
    ["forwarding", "done"],
    ["filter", "done"],
    ["locations", "upcoming"],
  ]);
  assert.equal(setupGuide(outOfOrder).current, "enable");
  assert.deepEqual(states({ ...EVERYTHING_DONE, location_mappings: 0 }).at(-1), ["locations", "current"]);
});

test("CPS-109 forwarding counts as done once ClassPass's own mail arrives, even if Gmail's confirmation never reached us", () => {
  const noConfirmation = { ...EVERYTHING_DONE, gmail_confirmation_received: false, gmail_confirmation_at: null };
  assert.ok(setupGuide(noConfirmation).steps.every((s) => s.done), "a working setup is all green");
  assert.equal(setupGuide(noConfirmation).complete, true);
  // With neither, forwarding is still the step to do.
  assert.equal(setupGuide({ ...NOTHING_DONE, enabled: true }).current, "forwarding");
});

test("CPS-110 the location step is done once one location is mapped; a new unmapped name later doesn't undo it", () => {
  const upToLocations = { ...EVERYTHING_DONE, first_classpass_booking_at: null };
  const locations = (setup: ClassPassSetup) => setupGuide(setup).steps.find((s) => s.key === "locations")?.done;
  assert.equal(locations({ ...upToLocations, location_mappings: 0 }), false);
  assert.equal(locations({ ...upToLocations, location_mappings: 1, unmapped_location_reviews: 1 }), true);
  assert.equal(locations({ ...upToLocations, location_mappings: 1, unmapped_location_reviews: 0 }), true);
  assert.equal(setupGuide({ ...upToLocations, location_mappings: 0 }).current, "locations");
  assert.equal(setupGuide({ ...EVERYTHING_DONE, unmapped_location_reviews: 2 }).complete, true);
});

test("CPS-112 the page offers Gmail's confirmation link to open only when it leads to Gmail's forwarding settings", () => {
  const link = "https://mail-settings.google.com/mail/vf-%5BANGjdJ8_x%5D-y";
  assert.equal(gmailConfirmationHref(link), link);
  assert.equal(gmailConfirmationHref(null), null);
  assert.equal(gmailConfirmationHref("https://mail-settings.google.com.example/mail/vf-x"), null);
  assert.equal(gmailConfirmationHref("http://mail-settings.google.com/mail/vf-x"), null);
  assert.equal(gmailConfirmationHref("javascript:alert(1)"), null);
});

test("CPS-111 with every step done the guide is complete, has no current step, and stops asking for news", () => {
  const guide = setupGuide(EVERYTHING_DONE);
  assert.ok(guide.steps.every((s) => s.done && s.state === "done"));
  assert.equal(guide.current, null);
  assert.equal(guide.complete, true);
  assert.equal(guide.poll, false);
  // The guide doesn't wait on a first booking.
  assert.equal(setupGuide({ ...EVERYTHING_DONE, first_classpass_booking_at: null }).complete, true);
});

test("CPS-28 the mapping editor offers the studio's live Locations by name, never an archived one", () => {
  const offered = mappableLocations([
    { id: "b", name: "Harbour", archivedAt: null },
    { id: "a", name: "Annex", archivedAt: "2026-01-01T00:00:00Z" },
    { id: "c", name: "Bay", archivedAt: null },
  ]);
  assert.deepEqual(offered, [
    { id: "c", name: "Bay" },
    { id: "b", name: "Harbour" },
  ]);
});

test("the import status lists every outcome, a missing one as 0, and totals them", () => {
  const { rows, total } = outcomeRows({ ignored: 4, refused: 1 });
  assert.equal(rows.length, 8);
  assert.equal(rows.find((r) => r.outcome === "waitlisted")?.label, "Waitlisted");
  assert.equal(rows.find((r) => r.outcome === "ignored")?.count, 4);
  assert.equal(rows.find((r) => r.outcome === "refused")?.count, 1);
  assert.equal(rows.find((r) => r.outcome === "imported")?.count, 0);
  assert.equal(total, 5);
});

test("CPS-162 the roster check shows the active location's differences, and at every location those of one that can't be made active", () => {
  const at = (location_id: string): ClassPassRosterDifference => ({
    difference: "on_classpass_not_on_roster",
    location_id,
    class_id: null,
    class_name: "Yoga Stretch",
    starts_at: "2026-10-03T09:00:00Z",
    member_name: "Placeholder Member",
    booking_id: null,
    roster_received_at: "2026-10-03T00:00:00Z",
  });
  const all = [at("harbour"), at("annex"), at("archived")];
  const live = ["harbour", "annex"];
  const shown = (locationId?: string) => differencesAt(all, locationId, live).map((d) => d.location_id);
  assert.deepEqual(shown("harbour"), ["harbour", "archived"]);
  assert.deepEqual(shown("annex"), ["annex", "archived"]);
  assert.deepEqual(shown(), ["harbour", "annex", "archived"]);
});

test("CPS-81, CPS-82 the ClassPass page names each roster difference by where the member is and isn't", () => {
  assert.equal(ROSTER_DIFFERENCE_LABELS.on_classpass_not_on_roster, "On ClassPass, not on roster");
  assert.equal(ROSTER_DIFFERENCE_LABELS.on_roster_not_on_classpass, "On roster, not on ClassPass");
});
