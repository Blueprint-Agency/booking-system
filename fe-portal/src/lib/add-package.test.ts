import test from "node:test";
import assert from "node:assert/strict";
import {
  addPackagePayload,
  addPackageSummary,
  isWorkshopSale,
  merchChoices,
  priceCents,
  saleOption,
  saleRequest,
  STAFF_SALE_METHODS,
  submitLabel,
  workshopChoices,
  type AddPackageForm,
  type CatalogMerch,
  type PackageChoice,
} from "./add-package";
import { fetchWorkshopsToSell, type PricedWorkshop } from "./workshop-prices";

const bundle: PackageChoice = {
  value: "class:b1",
  kind: "class",
  id: "b1",
  name: "Bundle of 10",
  priceSgd: "180.00",
  unlimited: false,
  durationMonths: null,
  instructorBound: false,
};
const plan: PackageChoice = { ...bundle, id: "u1", priceSgd: "300.00", unlimited: true, durationMonths: 3 };

const form = (over: Partial<AddPackageForm> = {}): AddPackageForm => ({
  requestId: "r1",
  chosen: bundle,
  price: "180.00",
  method: "card",
  processedBy: "customer",
  note: "",
  locationId: "",
  crossLocation: false,
  crossLocationRateSgd: "20.00",
  instructorId: "",
  ...over,
});

test("PKG-100 the catalogue price paid by card or PayNow needs no note", () => {
  assert.deepEqual(addPackagePayload(form({ method: "paynow" })), {
    request_id: "r1",
    package_kind: "class",
    package_id: "b1",
    price_sgd: "180.00",
    total_sgd: "180.00",
    payment_method: "paynow",
    processed_by: "customer",
    note: null,
    location_id: null,
    cross_location: false,
    instructor_id: null,
  });
  assert.equal(addPackagePayload(form({ method: null })), null, "how it was paid is never assumed");
});

test("PKG-136, PKG-140 the form offers Card, PayNow, Cash, Bank transfer and Gift, and cash or a transfer is sent for whatever is sold, at its price and with no note", () => {
  assert.deepEqual(STAFF_SALE_METHODS.map((m) => m.label), ["Card", "PayNow", "Cash", "Bank transfer", "Gift"]);
  const [item] = merchChoices([mat]);
  const [place] = workshopChoices(SG, [retreat]);
  const sold = [{ price: "180.00" }, { chosen: item!, price: "45.00" }, { chosen: place!, price: "780.00" }];
  for (const over of sold) {
    for (const method of ["cash", "bank_transfer"] as const) {
      const sent = addPackagePayload(form({ ...over, method }));
      assert.deepEqual([sent?.payment_method, sent?.total_sgd, sent?.note], [method, over.price, null]);
    }
  }
});

test("FIN-117 no sale, whatever is sold, can be added until staff say who sold it", () => {
  const [item] = merchChoices([mat]);
  const [place] = workshopChoices(SG, [retreat]);
  for (const sold of [{}, { chosen: item!, price: "45.00" }, { chosen: place!, price: "780.00" }]) {
    assert.equal(addPackagePayload(form({ ...sold, processedBy: "" })), null);
    assert.equal(addPackagePayload(form({ ...sold, processedBy: "staff-1" }))?.processed_by, "staff-1");
  }
});

test("PKG-100 a changed price, lower or higher, waits for a note", () => {
  for (const price of ["150", "200.50"]) {
    assert.equal(addPackageSummary(form({ price })).noteRequired, true);
    assert.equal(addPackagePayload(form({ price, note: "  " })), null);
    assert.equal(addPackagePayload(form({ price, note: "Agreed" }))?.price_sgd, Number(price).toFixed(2));
  }
  assert.equal(addPackageSummary(form({ price: "180" })).noteRequired, false, "180 is 180.00");
});

test("PKG-100 a gift is S$0, and S$0 is a gift whichever method was picked", () => {
  const gift = addPackagePayload(form({ method: "gift", note: "Prize" }));
  assert.deepEqual([gift?.price_sgd, gift?.payment_method], ["0.00", "gift"]);
  for (const method of ["card", null] as const) {
    const free = addPackagePayload(form({ method, price: "0", note: "Prize" }));
    assert.deepEqual([free?.price_sgd, free?.payment_method], ["0.00", "gift"]);
  }
  assert.equal(addPackagePayload(form({ method: "gift" })), null, "a gift says why");
});

test("PKG-100 the Add-On is charged on top for the plan's months, and is free with a gift", () => {
  const withAddOn = form({ chosen: plan, price: "300.00", locationId: "l1", crossLocation: true });
  assert.deepEqual(
    [addPackageSummary(withAddOn).addOnSgd, addPackageSummary(withAddOn).totalSgd],
    ["60.00", "360.00"],
  );
  const sent = addPackagePayload(withAddOn);
  assert.deepEqual([sent?.price_sgd, sent?.total_sgd], ["300.00", "360.00"], "the total shown is sent to be checked");
  assert.equal(addPackageSummary({ ...withAddOn, method: "gift" }).totalSgd, "0.00");
  // Still something to pay, so not a gift.
  assert.equal(addPackagePayload({ ...withAddOn, price: "0", note: "Free plan" })?.payment_method, "card");
  assert.equal(addPackagePayload({ ...withAddOn, locationId: "" }), null, "a plan names its home studio");
});

const SG = "Asia/Singapore";
const days = (starts_at: string, ends_at: string, days_count: number) => ({ starts_at, ends_at, days_count });
/** A moment before the retreat's first day. */
const BEFORE = Date.parse("2027-01-02T00:00:00Z");

const retreat: PricedWorkshop = {
  id: "w1",
  name: "Island Retreat",
  location_name: "Harbour",
  ...days("2027-01-09T01:00:00Z", "2027-01-11T09:00:00Z", 3),
  already_booked: false,
  tiers: [
    {
      id: "t1",
      name: "Shared room",
      regular_price_sgd: "880.00",
      price_sgd: "780.00",
      reduction: { by: "early_bird", until: "2027-01-05T10:00:00Z" },
      places_left: 4,
      ...days("2027-01-09T01:00:00Z", "2027-01-11T09:00:00Z", 3),
    },
    {
      id: "t2",
      name: "Day pass",
      regular_price_sgd: "180.00",
      price_sgd: "180.00",
      reduction: null,
      places_left: 0,
      ...days("2027-01-10T01:00:00Z", "2027-01-10T09:00:00Z", 1),
    },
  ],
};

test("WSP-87 a workshop is listed tier by tier under its own heading, at the price now, with the days that tier covers and where", () => {
  const [shared, day] = workshopChoices(SG, [retreat], BEFORE);
  assert.deepEqual(saleOption(shared!), {
    value: "workshop:t1",
    label: "Island Retreat · Shared room",
    group: "Workshops & retreats",
    trailing: "S$780",
    detail: "9 Jan – 11 Jan 2027 · 3 days · Harbour",
    disabled: false,
  });
  const full = saleOption(day!);
  assert.deepEqual([full.disabled, full.detail], [true, "Full · Sun 10 Jan 2027, 9:00am – 5:00pm · Harbour"]);
  const held = workshopChoices(SG, [{ ...retreat, already_booked: true }]).map(saleOption);
  assert.ok(held.every((o) => o.disabled && o.detail?.startsWith("Already booked · ")));
  assert.deepEqual(saleOption(bundle), {
    value: "class:b1",
    label: "Bundle of 10",
    group: "Class packages",
    trailing: "S$180",
  });
});

test("WSP-87 a workshop sale names its tier and nothing a package needs, and obeys the same price, note and gift rules", () => {
  const [shared, day] = workshopChoices(SG, [retreat]);
  const sale = form({ chosen: shared!, price: "780.00", locationId: "l1", crossLocation: true, instructorId: "i1" });
  const sent = addPackagePayload(sale)!;
  assert.ok(isWorkshopSale(sent));
  assert.deepEqual(sent, {
    request_id: "r1",
    workshop_id: "w1",
    workshop_tier_id: "t1",
    price_sgd: "780.00",
    total_sgd: "780.00",
    payment_method: "card",
    processed_by: "customer",
    note: null,
  });
  assert.equal(addPackagePayload({ ...sale, price: "880" }), null, "the regular price is not the price now");
  assert.equal(addPackagePayload({ ...sale, method: "gift", note: "Prize" })?.price_sgd, "0.00");
  assert.equal(addPackagePayload({ ...sale, chosen: day!, price: "180.00" }), null, "a full tier");
  assert.equal(isWorkshopSale(addPackagePayload(form())!), false);
});

const mat: CatalogMerch = { id: "m1", title: "Cork Mat", price_sgd: "45.00", archived_at: null };

test("MRC-20 Merch is listed under its own heading with its name and price, and an archived item is left out", () => {
  const old: CatalogMerch = { ...mat, id: "m2", title: "Old towel", archived_at: "2026-12-01T00:00:00Z" };
  assert.deepEqual(merchChoices([mat, old]).map(saleOption), [
    { value: "merch:m1", label: "Cork Mat", group: "Merch", trailing: "S$45" },
  ]);
});

test("MRC-20 a Merch sale names its item and nothing a package needs, and obeys the same price, note and gift rules", () => {
  const [item] = merchChoices([mat]);
  const sale = form({ chosen: item!, price: "45.00", locationId: "l1", crossLocation: true, instructorId: "i1" });
  assert.deepEqual(addPackagePayload(sale), {
    request_id: "r1",
    merch_id: "m1",
    price_sgd: "45.00",
    total_sgd: "45.00",
    payment_method: "card",
    processed_by: "customer",
    note: null,
  });
  assert.equal(addPackagePayload({ ...sale, method: null }), null, "how it was paid is never assumed");
  assert.equal(addPackagePayload({ ...sale, price: "40" }), null, "a changed price waits for a note");
  assert.equal(addPackagePayload({ ...sale, price: "40", note: "Display piece" })?.total_sgd, "40.00");
  assert.equal(addPackagePayload({ ...sale, method: "gift" }), null, "a gift says why");
  const gift = addPackagePayload({ ...sale, method: "gift", note: "Prize" });
  assert.deepEqual([gift?.price_sgd, gift?.payment_method], ["0.00", "gift"]);
});

test("MRC-20 the button and the reply are worded for what is picked, and each sale goes to its own route", () => {
  const [item] = merchChoices([mat]);
  const [shared] = workshopChoices(SG, [retreat]);
  assert.deepEqual(
    [null, bundle, item!, shared!].map((chosen) => submitLabel(chosen, false)),
    ["Add sale", "Add package", "Add merch", "Add and book place"],
  );
  assert.equal(submitLabel(shared!, true), "Add anyway");

  const sent = [
    form(),
    form({ chosen: item!, price: "45.00" }),
    form({ chosen: shared!, price: "780.00" }),
  ].map((f) => saleRequest(addPackagePayload(f)!));
  assert.deepEqual(
    sent.map((s) => s.path),
    ["packages", "merch-orders", "workshop-bookings"],
  );
  assert.match(sent[1]!.done, /^Merch added\./);
});

test("WSP-87 every upcoming workshop is offered, then every ended one, however many pages they come in", async () => {
  const asked: unknown[] = [];
  const api = {
    get: async <T>(path: string, query?: Record<string, string | number>): Promise<T> => {
      asked.push([path, query]);
      return { workshops: [{ ...retreat, id: `${query!.view}${query!.page}` }], total: 2 } as T;
    },
  };
  assert.deepEqual(
    (await fetchWorkshopsToSell(api, "c1")).map((w) => w.id),
    ["upcoming1", "upcoming2", "past1", "past2"],
  );
  const page = (view: string, n: number) => [
    "/portal/admin/workshops/price-list",
    { view, client_id: "c1", page: n, page_size: 100 },
  ];
  assert.deepEqual(asked, [page("upcoming", 1), page("upcoming", 2), page("past", 1), page("past", 2)]);
});

test("WSP-90 a tier whose days are over says it has passed, with its date, and can still be picked", () => {
  const after = Date.parse("2027-01-10T12:00:00Z");
  const [shared, day] = workshopChoices(SG, [retreat], after).map(saleOption);
  assert.equal(shared!.detail, "9 Jan – 11 Jan 2027 · 3 days · Harbour");
  assert.equal(day!.detail, "Full · Passed · Sun 10 Jan 2027, 9:00am – 5:00pm · Harbour");
  const [over] = workshopChoices(SG, [retreat], Date.parse("2027-02-01T00:00:00Z")).map(saleOption);
  assert.deepEqual([over!.disabled, over!.detail], [false, "Passed · 9 Jan – 11 Jan 2027 · 3 days · Harbour"]);
});

test("PKG-100 a price is dollars, to at most the cent", () => {
  assert.equal(priceCents(" 12.5 "), 1250);
  for (const bad of ["", "-1", "1.234", "abc", "1e3"]) assert.equal(priceCents(bad), null, bad);
  assert.equal(addPackagePayload(form({ price: "1.234", note: "x" })), null);
});
