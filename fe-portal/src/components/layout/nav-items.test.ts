import test from "node:test";
import assert from "node:assert/strict";
import { followsLocation, groupOf, NAV_GROUPS, NAV_ITEMS, waitingIn } from "./nav-items";
import { visibleToRole } from "@/lib/staff-role";

// The Inbox and Notifications screens read fixture data that made untrue
// claims about refunds and about which emails are sent. They are hidden
// until they can be wired to the backend, so staff must have no way to reach them.
test("the sidebar offers no Inbox or Notifications screen", () => {
  const hrefs = NAV_ITEMS.map((item) => item.href);
  assert.ok(!hrefs.includes("/admin/inbox"), "Inbox is still in the nav");
  assert.ok(!hrefs.includes("/admin/notifications"), "Notifications is still in the nav");
});

// Every Receipt in the studio is the studio's money, for its admins.
test("INV-54 the sidebar offers Receipts under Money to an admin, and never to an instructor", () => {
  const receipts = NAV_ITEMS.find((item) => item.href === "/admin/receipts");
  assert.ok(receipts, "Receipts is in the nav");
  assert.equal(receipts.label, "Receipts");
  assert.equal(receipts.group, "Money");
  assert.equal(visibleToRole(receipts, "admin"), true);
  assert.equal(visibleToRole(receipts, "instructor"), false);
});

// Which emails go out is the platform's choice while it is on Resend Free.
test("NTF-47 the sidebar offers no Emails screen", () => {
  assert.equal(NAV_ITEMS.find((item) => item.href === "/admin/emails"), undefined);
});

test("SCH-65 the sidebar offers Entities under Settings to an admin, and never to an instructor", () => {
  const entities = NAV_ITEMS.find((item) => item.href === "/admin/entities");
  assert.ok(entities, "Entities is in the nav");
  assert.equal(entities.label, "Entities");
  assert.equal(entities.group, "Settings");
  assert.equal(visibleToRole(entities, "admin"), true);
  assert.equal(visibleToRole(entities, "instructor"), false);
});

// The ClassPass page shows the active location's bookings, so it sits with the other location pages.
test("CPS-19 the sidebar offers ClassPass to an admin among the active location's pages, right under PT Requests, and never to an instructor", () => {
  const classpass = NAV_ITEMS.find((item) => item.href === "/admin/classpass");
  assert.ok(classpass, "ClassPass is in the nav");
  assert.equal(classpass.label, "ClassPass");
  const here = NAV_ITEMS.filter((item) => item.group === "Location").map((item) => item.label);
  assert.equal(here[here.indexOf("PT Requests") + 1], "ClassPass");
  assert.equal(visibleToRole(classpass, "admin"), true);
  assert.equal(visibleToRole(classpass, "instructor"), false);
});

test("WSP-78 the sidebar offers Workshops & Retreats under Packages to an admin, right after Private Sessions, and never to an instructor", () => {
  const workshops = NAV_ITEMS.find((item) => item.href === "/admin/workshops");
  assert.ok(workshops, "Workshops & Retreats is in the nav");
  assert.equal(workshops.label, "Workshops & Retreats");
  const packages = NAV_ITEMS.filter((item) => item.group === "Packages").map((item) => item.label);
  assert.equal(packages[packages.indexOf("Private Sessions") + 1], "Workshops & Retreats");
  assert.equal(visibleToRole(workshops, "admin"), true);
  assert.equal(visibleToRole(workshops, "instructor"), false);
  // The editor opened from there keeps the group open, and lists every location's.
  assert.equal(groupOf("/admin/workshops/123/edit"), "Packages");
  assert.equal(followsLocation("/admin/workshops"), false);
});

test("ADM-14 the location's pages and the everyday ones are always in view and everything else folds into four groups", () => {
  const labels = (place: string) => NAV_ITEMS.filter((item) => item.group === place).map((item) => item.label);
  assert.deepEqual(labels("Location"), ["Schedule", "Attendance", "PT Requests", "ClassPass", "Rooms"]);
  assert.deepEqual(labels("Studio"), ["Customers", "Corporate Requests"]);
  assert.deepEqual(NAV_GROUPS.map((g) => g.group), ["Money", "Packages", "Team", "Settings"]);
  assert.deepEqual(labels("Settings"), [
    "Class Types",
    "Entities",
    "Global Policy",
    "Business details",
    "PayNow settings",
  ]);
  // No item is in a place the menu doesn't draw.
  const drawn = new Set<string>(["Location", "Studio", ...NAV_GROUPS.map((g) => g.group)]);
  assert.deepEqual(NAV_ITEMS.filter((item) => !drawn.has(item.group)), []);
  // Two rows never read the same.
  assert.equal(new Set(NAV_ITEMS.map((item) => item.label)).size, NAV_ITEMS.length);
});

test("ADM-14 a page's group is the one that opens, from the page itself or one beneath it", () => {
  assert.equal(groupOf("/admin/paynow"), "Money");
  assert.equal(groupOf("/admin/paynow-settings"), "Settings");
  assert.equal(groupOf("/admin/packages/promo-codes/new"), "Packages");
  assert.equal(groupOf("/admin/receipts/123"), "Money");
  assert.equal(groupOf("/admin/schedule"), null);
  assert.equal(groupOf("/admin/customers/123"), null);
  // In the account menu, not this one.
  assert.equal(groupOf("/admin/my-leave"), null);
});

test("ADM-14 a closed group counts everything waiting inside it", () => {
  const money = NAV_ITEMS.filter((item) => item.group === "Money");
  assert.equal(waitingIn(money, { paynow: 3, part_payments: 2, leave: 5 }), 5);
  assert.equal(waitingIn(money, {}), 0);
  // Every count the attention summary has is shown on exactly one row.
  const badges = NAV_ITEMS.flatMap((item) => item.badge ?? []).sort();
  assert.deepEqual(badges, [
    "check_in",
    "classpass",
    "corporate_requests",
    "leave",
    "part_payments",
    "paynow",
    "pt_requests",
  ]);
});

test("ADM-15 the location switcher goes with the pages it filters, and no others", () => {
  for (const path of [
    "/admin/schedule",
    "/admin/schedule/new/class",
    "/admin/check-in",
    "/admin/pt-requests",
    "/admin/classpass",
    "/admin/rooms",
  ]) {
    assert.equal(followsLocation(path), true, path);
  }
  for (const path of ["/admin/customers", "/admin/finance", "/admin/corporate-requests", "/admin/staff", "/admin/policy", "/admin/my-leave"]) {
    assert.equal(followsLocation(path), false, path);
  }
});
