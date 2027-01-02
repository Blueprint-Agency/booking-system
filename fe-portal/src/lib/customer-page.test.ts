import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asksForCreditHistory,
  bookingsShown,
  customerSearch,
  findPurchase,
  parseCustomerView,
  type CustomerView,
} from "./customer-page";

const PLAIN: CustomerView = { tab: "packages", packages: "current", bookings: null };

test("CUS-59 a plain address opens the current packages, and one that makes no sense does too", () => {
  for (const search of ["", "?tab=nope", "?show=nope", "?tab=packages&show=history"]) {
    assert.deepEqual(parseCustomerView(search), PLAIN, search);
  }
});

test("CUS-59 the tab and its list go into the address and come back out of it", () => {
  const views: [CustomerView, string][] = [
    [PLAIN, ""],
    [{ ...PLAIN, packages: "past" }, "?show=past"],
    [{ ...PLAIN, packages: "workshops" }, "?show=workshops"],
    [{ ...PLAIN, tab: "bookings" }, "?tab=bookings"],
    [{ ...PLAIN, tab: "bookings", bookings: "cancelled" }, "?tab=bookings&show=cancelled"],
    [{ ...PLAIN, tab: "payments" }, "?tab=payments"],
    [{ ...PLAIN, tab: "account" }, "?tab=account"],
  ];
  for (const [view, search] of views) {
    assert.equal(customerSearch("", view), search);
    assert.deepEqual(parseCustomerView(search), view, search);
  }
});

test("CUS-59 picking a tab replaces the old one and lets go of the purchase a link named, and nothing else", () => {
  const view = { ...PLAIN, tab: "payments" as const };
  assert.equal(customerSearch("?purchase=p1&tab=bookings&show=history&keep=1", view), "?keep=1&tab=payments");
  assert.equal(customerSearch("?booking=b1", view), "?tab=payments");
});

test("CUS-60 an address from when Credit history was a tab still asks for it, under Packages", () => {
  assert.equal(asksForCreditHistory("?tab=credits"), true);
  assert.equal(asksForCreditHistory("?tab=payments"), false);
  assert.equal(parseCustomerView("?tab=credits").tab, "packages");
});

test("CUS-59 Bookings opens on what is to come, unless only what was held has anything in it", () => {
  const some = [{}] as never[];
  assert.equal(bookingsShown(null, { upcoming_bookings: some, past_bookings: some }), "upcoming");
  assert.equal(bookingsShown(null, { upcoming_bookings: [], past_bookings: some }), "history");
  assert.equal(bookingsShown(null, { upcoming_bookings: [], past_bookings: [] }), "upcoming");
  assert.equal(bookingsShown("cancelled", { upcoming_bookings: some, past_bookings: some }), "cancelled");
});

test("CUS-60 a purchase a link names is found in whichever list holds it, with what to open on it", () => {
  const profile = {
    packages: [{ id: "k1", purchase_id: "p-current" }],
    past_packages: [{ id: "k2", purchase_id: "p-past" }, { id: "k3", purchase_id: null }],
    workshop_purchases: [
      { booking_id: "b1", purchase_id: "p-workshop" },
      { booking_id: "b2", purchase_id: null },
    ],
    open_purchases: [{ id: "p-part" }],
    payments: [
      { id: "y1", sale_refund: { purchase_id: "p-merch" } },
      { id: "y2", sale_refund: null },
    ],
  } as unknown as Parameters<typeof findPurchase>[0];

  assert.deepEqual(findPurchase(profile, "p-current"), {
    view: { tab: "packages", packages: "current" },
    open: { kind: "package", id: "k1" },
  });
  assert.deepEqual(findPurchase(profile, "p-past"), {
    view: { tab: "packages", packages: "past" },
    open: { kind: "package", id: "k2" },
  });
  for (const [wanted, id] of [["p-workshop", "b1"], ["b2", "b2"]] as const) {
    assert.deepEqual(findPurchase(profile, wanted), {
      view: { tab: "packages", packages: "workshops" },
      open: { kind: "workshop", id },
    });
  }
  assert.deepEqual(findPurchase(profile, "p-part"), { view: {}, open: { kind: "part_paid", id: "p-part" } });
  assert.deepEqual(findPurchase(profile, "p-merch"), { view: { tab: "payments" }, open: { kind: "payment", id: "y1" } });
  assert.deepEqual(findPurchase(profile, "p-unknown"), { view: { tab: "payments" }, open: null }, "only its payment stands for it");
  assert.equal(findPurchase({ ...profile, payments: [] }, "p-unknown"), null, "gone, so the page opens as usual");
});
