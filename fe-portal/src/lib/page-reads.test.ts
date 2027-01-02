import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Api } from "./api";
import { clearCatalogCache, fetchActiveInstructors } from "./catalog";
import { ADDRESSES, pageReads, shellReads } from "./page-reads";

const ZONE = "Asia/Singapore";
const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
  clearCatalogCache();
});

const window = (from: string, to: string) => new URLSearchParams({ from, to }).toString();

test("a page behind the workspace waits for the staff member and the session; any other for the session", () => {
  assert.deepEqual(shellReads("/admin/schedule?view=day"), ["/portal/auth/me", "/auth/staff/get-session"]);
  assert.deepEqual(shellReads("/instructor/leave"), ["/portal/auth/me", "/auth/staff/get-session"]);
  assert.deepEqual(shellReads("/login"), ["/auth/staff/get-session"]);
});

test("the schedule is read for the studio's own day and week, and the one its address names", () => {
  // Already Thursday in Singapore.
  Date.now = () => Date.parse("2027-03-03T20:00:00Z");
  const day = window("2027-03-03T16:00:00.000Z", "2027-03-04T16:00:00.000Z");
  const week = window("2027-02-28T16:00:00.000Z", "2027-03-07T16:00:00.000Z");
  const at = (query: string) => `/portal/admin/schedule?${query}&location_id={location}`;
  assert.deepEqual(pageReads("/admin/schedule", ZONE)[0], ["admin-schedule-position", at(day), at(week)]);
  assert.equal(pageReads("/admin/schedule?date=2027-03-04&view=day", ZONE)[0], at(day));
  // An address naming the day alone never opens where the tab was.
  assert.deepEqual(pageReads("/admin/schedule?date=2027-03-04", ZONE)[0], ["", at(day), at(week)]);
});

test("a link to the schedule reads where this tab left it", () => {
  const stored = () => ({ date: "2027-05-12", view: "day" }) as const;
  const day = window("2027-05-11T16:00:00.000Z", "2027-05-12T16:00:00.000Z");
  assert.equal(pageReads("/instructor/schedule", ZONE, stored)[0], `/portal/instructor/schedule?${day}`);
});

test("a list opened at a search, a filter or another day is left to the page", () => {
  assert.equal(pageReads("/admin/customers", ZONE).length, 1);
  assert.deepEqual(pageReads("/admin/customers?q=kaur", ZONE), []);
  assert.deepEqual(pageReads("/admin/check-in?date=2027-01-01", ZONE), []);
});

test("the bell's link to another location reads nothing before the switch", () => {
  assert.deepEqual(pageReads("/admin/pt-requests?location=1&request=2", ZONE), []);
});

test("a page about one thing reads that thing", () => {
  assert.deepEqual(pageReads("/admin/customers/abc", ZONE), ["/portal/admin/clients/abc"]);
  assert.equal(pageReads("/admin/schedule/workshop/abc/edit", ZONE)[0], "/portal/admin/workshops/abc");
  assert.deepEqual(pageReads("/admin/schedule/new/series", ZONE), []);
});

test("what the catalog holds is not asked for again", async () => {
  const before = pageReads("/admin/schedule/class/abc", ZONE);
  assert.ok(before.includes("/portal/admin/instructors"));
  await fetchActiveInstructors({ get: async () => ({ instructors: [] }) } as unknown as Api);
  const after = pageReads("/admin/schedule/class/abc", ZONE);
  assert.deepEqual(after, before.filter((read) => read !== "/portal/admin/instructors"));
});

test("ADM-37 the journey that opens the pages opens every one listed here", () => {
  const journey = readFileSync(new URL("../../../e2e/journeys/early-reads.spec.ts", import.meta.url), "utf8");
  assert.deepEqual(
    ADDRESSES.filter((address) => !journey.includes(`'${address}'`)),
    [],
  );
});

test("an unknown page, and one that needs the studio's time zone without it, read nothing", () => {
  assert.deepEqual(pageReads("/admin/nowhere", ZONE), []);
  assert.deepEqual(pageReads("/admin/schedule", null), []);
  assert.deepEqual(pageReads("/instructor/payroll", null), []);
});
