import test from "node:test";
import assert from "node:assert/strict";
import { NAV_ITEMS } from "./nav-items";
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
test("INV-54 the sidebar offers Receipts under Finance to an admin, and never to an instructor", () => {
  const receipts = NAV_ITEMS.find((item) => item.href === "/admin/receipts");
  assert.ok(receipts, "Receipts is in the nav");
  assert.equal(receipts.label, "Receipts");
  assert.equal(receipts.group, "Finance");
  assert.equal(visibleToRole(receipts, "admin"), true);
  assert.equal(visibleToRole(receipts, "instructor"), false);
});

test("NTF-47 the sidebar offers Emails under Settings to an admin, and never to an instructor", () => {
  const emails = NAV_ITEMS.find((item) => item.href === "/admin/emails");
  assert.ok(emails, "Emails is in the nav");
  assert.equal(emails.label, "Emails");
  assert.equal(emails.group, "Settings");
  assert.equal(visibleToRole(emails, "admin"), true);
  assert.equal(visibleToRole(emails, "instructor"), false);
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
  const here = NAV_ITEMS.filter((item) => item.workspaceScoped).map((item) => item.label);
  assert.equal(here[here.indexOf("PT Requests") + 1], "ClassPass");
  assert.equal(visibleToRole(classpass, "admin"), true);
  assert.equal(visibleToRole(classpass, "instructor"), false);
});
