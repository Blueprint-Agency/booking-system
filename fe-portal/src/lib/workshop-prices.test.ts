import test from "node:test";
import assert from "node:assert/strict";
import {
  editWorkshopHref,
  newWorkshopHref,
  placesText,
  readWorkshopList,
  reductionText,
  tierPrice,
  workshopDates,
  workshopListBack,
  workshopListHref,
} from "./workshop-prices";

const SG = "Asia/Singapore";
const opensOn = { view: "upcoming", page: 1, pageSize: 25 } as const;

test("WSP-76 the list opens on Upcoming, keeps its place in the address bar, and ignores nonsense there", () => {
  assert.deepEqual(readWorkshopList(""), opensOn);
  assert.equal(workshopListHref(opensOn), "/admin/workshops");
  const past = { view: "past", page: 2, pageSize: 50 } as const;
  assert.deepEqual(readWorkshopList(new URL(workshopListHref(past), "https://x.test").search), past);
  assert.deepEqual(readWorkshopList("?view=deleted&page=-1&size=7"), opensOn);
});

test("WSP-76 the editor opened from the list leads back to the list where it was", () => {
  const past = { view: "past", page: 2, pageSize: 25 } as const;
  for (const href of [editWorkshopHref("w1", past), newWorkshopHref(past)]) {
    const { pathname, search } = new URL(href, "https://x.test");
    assert.match(pathname, /^\/admin\/workshops\/(w1\/edit|new)$/);
    assert.deepEqual(workshopListBack(search), {
      href: "/admin/workshops?view=past&page=2",
      label: "Back to Workshops & Retreats",
    });
  }
  assert.equal(workshopListBack("").href, "/admin/workshops");
});

test("WSP-77 a workshop's dates read on the studio's clock: one day with its times, several as a range", () => {
  // 01:00 UTC is 9am in Singapore.
  const day = { starts_at: "2027-01-09T01:00:00Z", ends_at: "2027-01-09T09:00:00Z", days_count: 1 };
  assert.equal(workshopDates(SG, day), "Sat 9 Jan 2027, 9:00am – 5:00pm");
  assert.equal(workshopDates(SG, { ...day, ends_at: "2027-01-11T09:00:00Z", days_count: 3 }), "9 Jan – 11 Jan 2027 · 3 days");
  assert.equal(
    workshopDates(SG, { starts_at: "2026-12-31T01:00:00Z", ends_at: "2027-01-01T09:00:00Z", days_count: 2 }),
    "31 Dec 2026 – 1 Jan 2027 · 2 days",
  );
  assert.equal(workshopDates(SG, { starts_at: null, ends_at: null, days_count: 0 }), "No dates yet");
});

test("WSP-77 a tier reads its price, Free at 0, what lowered it and until when, and the places left", () => {
  assert.equal(tierPrice("120.00"), "S$120");
  assert.equal(tierPrice("112.50"), "S$112.50");
  assert.equal(tierPrice("0.00"), "Free");
  const now = "2027-01-02T00:00:00Z";
  assert.equal(reductionText(SG, { by: "early_bird", until: "2027-01-05T10:00:00Z" }, now), "Early bird until 5 Jan, 6:00pm");
  // The last second of 5 January in Singapore.
  assert.equal(reductionText(SG, { by: "promotion", until: "2027-01-05T15:59:59Z" }, now), "Promotion until 5 Jan");
  assert.equal(reductionText(SG, { by: "promotion", until: "2028-01-05T15:59:59Z" }, now), "Promotion until 5 Jan 2028");
  assert.deepEqual([0, 1, 8].map(placesText), ["Full", "1 place left", "8 places left"]);
});
