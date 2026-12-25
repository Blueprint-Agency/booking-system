import test from "node:test";
import assert from "node:assert/strict";
import { clickLeavesPage, sameValue, type LinkClick } from "./unsaved-changes";

const HERE = "https://northwind.portal.test/admin/schedule/class/1?from=week#edit-class";

const click = (href: string, over: Partial<LinkClick> = {}): LinkClick => ({
  href: new URL(href, HERE).href,
  target: "",
  download: false,
  button: 0,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
});

test("ADM-12 a plain click on a link to another page, another address on this page or another site leaves it", () => {
  assert.equal(clickLeavesPage(click("/admin/policy"), HERE), true);
  assert.equal(clickLeavesPage(click("/admin/schedule/class/1?from=month"), HERE), true);
  assert.equal(clickLeavesPage(click("https://example.com/"), HERE), true);
  assert.equal(clickLeavesPage(click("/admin/policy", { target: "_self" }), HERE), true);
});

test("ADM-12 a click that opens another tab, downloads a file, starts an email or stays on the page is not asked about", () => {
  const away = "/admin/policy";
  for (const over of [
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
    { button: 1 },
    { target: "_blank" },
    { target: "receipt" },
    { download: true },
  ]) {
    assert.equal(clickLeavesPage(click(away, over), HERE), false, JSON.stringify(over));
  }
  assert.equal(clickLeavesPage(click("#edit-class"), HERE), false);
  assert.equal(clickLeavesPage(click("#roster"), HERE), false);
  assert.equal(clickLeavesPage(click("mailto:member@northwind.test"), HERE), false);
  assert.equal(clickLeavesPage(click("tel:+6580000000"), HERE), false);
});

test("ADM-12 a form is changed only while it differs from what it was filled with", () => {
  const filled = { date: "2026-08-12", capacity: { waitlist: 0, buffer: 2 }, supporting: [{ id: "a", pay: "" }] };
  assert.equal(sameValue(filled, structuredClone(filled)), true);
  assert.equal(sameValue({ ...filled, capacity: { buffer: 2, waitlist: 0 } }, filled), true);
  assert.equal(sameValue({ ...filled, date: "" }, filled), false);
  assert.equal(sameValue({ ...filled, supporting: [] }, filled), false);
  assert.equal(sameValue({ ...filled, supporting: [{ id: "a", pay: "50" }] }, filled), false);
  assert.equal(sameValue({ off: null }, { off: 0 }), false);
  assert.equal(sameValue([], {}), false);
});
