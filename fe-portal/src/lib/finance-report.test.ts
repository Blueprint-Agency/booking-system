import test from "node:test";
import assert from "node:assert/strict";
import { parseFinancePeriod, parseFinanceTab } from "./finance";
import { figuresRead, financeSearch, locationOptions, narrowTo, NEEDS_AMOUNT, NO_FILTER, paidOptions, parseReportFilter, staffOptions, toLedger, unlisted, unsetCount, WHAT_OPTIONS, whatOf, type Showing } from "./finance-report";

const MONTH = { from: "2026-12-01", to: "2026-12-31" };
const ANYA = "0a08f14d-d856-488a-9fed-cc4358b70401";

test("FIN-169 the period's figures are read once for each time the report's list is, and anew only for another period", () => {
  const on: Showing = { of: MONTH, tab: "report", filter: NO_FILTER, added: 0 };
  const paid = { ...NO_FILTER, show: "pay" };
  assert.equal(figuresRead(null, on), "anew");
  assert.equal(figuresRead(on, { ...on, of: { ...MONTH } }), "anew", "another period");
  assert.equal(figuresRead(on, { ...on, of: { ...MONTH }, filter: paid, added: 1 }), "anew", "and once, with all else changed");
  assert.equal(figuresRead(on, { ...on }), null, "an order or a page");
  assert.equal(figuresRead(on, { ...on, filter: paid }), "behind");
  assert.equal(figuresRead({ ...on, filter: paid }, on), "behind", "cleared");
  assert.equal(figuresRead(on, { ...on, added: 1 }), "behind");
  assert.equal(figuresRead(on, { ...on, filter: paid, added: 1 }), "behind", "an entry added, and its instructor's pay shown");
  const summary: Showing = { ...on, tab: "summary" };
  assert.equal(figuresRead(summary, { ...summary, filter: paid, added: 1 }), "behind", "an entry saved after Back to the summary");
  assert.equal(figuresRead(summary, on), "behind", "back on the report");
  assert.equal(figuresRead(on, { ...on, tab: "summary", filter: paid }), null, "no list is read on the summary");
});

test("FIN-92 an address is read back as it was written: the tab, the period and every filter but the search", () => {
  const filters = [
    NO_FILTER,
    { ...NO_FILTER, show: "pay", by: ANYA },
    { ...NO_FILTER, show: NEEDS_AMOUNT },
    { ...NO_FILTER, show: "customers", type: "type:credit", location: ANYA },
    { ...NO_FILTER, show: "sales", type: "category:classes", paid: "not_stripe:cash", by: "not_set", location: ANYA },
  ];
  for (const filter of filters) {
    for (const range of [MONTH, null]) {
      const written = financeSearch({ tab: "report", range, filter });
      assert.equal(parseFinanceTab(written), "report");
      assert.deepEqual(parseFinancePeriod(written, { from: "2020-01-01", to: "2020-01-02" }), range);
      assert.deepEqual(parseReportFilter(written), filter);
    }
  }
  assert.equal(financeSearch({ tab: "summary", range: MONTH, filter: filters[1]! }), "?from=2026-12-01&to=2026-12-31");
  // What is searched for is somebody's name, and an address is shared and logged.
  assert.ok(!financeSearch({ tab: "report", range: MONTH, filter: { ...NO_FILTER, q: "Mia" } }).includes("Mia"));
});

test("FIN-92 the bell's link opens what needs an amount, and the older tabs what they listed", () => {
  assert.equal(parseReportFilter("?needs_pay=1&from=2026-09-01&to=2026-10-15").show, NEEDS_AMOUNT);
  assert.equal(parseReportFilter("?tab=pay").show, "pay");
  assert.deepEqual(parseReportFilter("?tab=transactions"), NO_FILTER);
  assert.deepEqual(parseReportFilter("?tab=report&show=profit&type=type:soap&paid=shells&by=anyone&location=here"), NO_FILTER);
});

test("FIN-160 the Location filter offers any and each location, and an address asking for rows with none opens on any", () => {
  assert.deepEqual(locationOptions([{ id: "l-1", name: "Harbour" }, { id: "l-2", name: "Parkside" }]), [
    { value: "", label: "Any location" },
    { value: "l-1", label: "Harbour" },
    { value: "l-2", label: "Parkside" },
  ]);
  // What else the address asks for stands.
  assert.deepEqual(parseReportFilter("?tab=report&show=sales&location=unattributed"), { ...NO_FILTER, show: "sales" });
});

test("FIN-151 not knowing how many sessions need an amount is never none", () => {
  const needs = { ...NO_FILTER, show: NEEDS_AMOUNT };
  assert.equal(unsetCount(2, NO_FILTER, undefined), 2);
  assert.equal(unsetCount(0, needs, 3), 0, "the summary's count is the period's");
  assert.equal(unsetCount(undefined, NO_FILTER, 0), null);
  assert.equal(unsetCount(undefined, needs, undefined), null);
  assert.equal(unsetCount(undefined, needs, 3), 3);
  assert.equal(unsetCount(undefined, { ...needs, by: ANYA }, 0), null, "one instructor's are not everybody's");
});

test("FIN-130, FIN-145 each choice asks the backend for its rows", () => {
  const ask = (patch: Partial<typeof NO_FILTER>) => {
    const { side, needsPay, type, category, through, method } = toLedger({ ...NO_FILTER, ...patch });
    return Object.fromEntries(Object.entries({ side, needsPay, type, category, through, method }).filter(([, v]) => v));
  };
  assert.deepEqual(ask({}), {});
  assert.deepEqual(ask({ show: NEEDS_AMOUNT }), { needsPay: true });
  assert.deepEqual(ask({ show: "sales", type: "category:pt" }), { side: "sales", category: "pt" });
  assert.deepEqual(ask({ type: "type:trial" }), { type: "trial" });
  // A workshop's ticket and the pay for teaching it are one Type.
  assert.deepEqual(ask({ type: "pay:workshop" }), { side: "pay", type: "workshop" });
  assert.deepEqual(ask({ paid: "card" }), { method: "card" });
  assert.deepEqual(ask({ paid: "stripe" }), { through: "stripe" });
  assert.deepEqual(ask({ paid: "not_stripe:card" }), { through: "not_stripe", method: "card" });
  assert.deepEqual(ask({ paid: "not_recorded" }), { through: "not_recorded" });
});

test("FIN-130, FIN-162 no filter offers two choices of one value, and each starts on everything", () => {
  for (const options of [WHAT_OPTIONS, paidOptions(true, "")]) {
    assert.equal(options[0]!.value, "");
    assert.equal(new Set(options.map((o) => o.value)).size, options.length);
  }
});

test("FIN-162 one dropdown says what is listed: everything, sales of each kind, refunds or instructor pay, and each asks for its rows", () => {
  assert.deepEqual(
    WHAT_OPTIONS.map((o) => [o.group ?? "", o.label]),
    [
      ["", "Everything"],
      ...["All sales", "Classes", "Private sessions", "Workshops & retreats", "Corporate", "Merch", "Discounted"].map((l) => ["Sales", l]),
      ["", "Refunds"],
      ["Instructor pay", "All instructor pay"],
      ["Instructor pay", "Needs an amount"],
    ],
  );
  const asks = Object.fromEntries(
    WHAT_OPTIONS.map((o) => {
      const { side, category, type, needsPay } = toLedger({ ...NO_FILTER, ...narrowTo(o.value) });
      return [o.label, [side || null, category ?? type ?? null, needsPay]];
    }),
  );
  assert.deepEqual(asks, {
    Everything: [null, "", false],
    "All sales": ["sales", "", false],
    Classes: ["sales", "classes", false],
    "Private sessions": ["sales", "pt", false],
    "Workshops & retreats": ["sales", "workshops", false],
    Corporate: ["sales", "corporate", false],
    Merch: ["sales", "merch", false],
    Discounted: ["discounted", "", false],
    Refunds: ["refunds", "", false],
    "All instructor pay": ["pay", "", false],
    "Needs an amount": [null, "", true],
  });
  for (const o of WHAT_OPTIONS) {
    assert.equal(whatOf(narrowTo(o.value)), o.value);
    const written = financeSearch({ tab: "report", range: MONTH, filter: { ...NO_FILTER, ...narrowTo(o.value) } });
    assert.equal(whatOf(parseReportFilter(written)), o.value, "kept by a reload");
  }
});

test("FIN-161 a payment is in the app or outside it, each in words under its heading, and the closed button tells two of one name apart", () => {
  const seen = paidOptions(true, "");
  assert.deepEqual(
    seen.map((o) => [o.group ?? "", o.label, o.chosen ?? o.label]),
    [
      ["", "Any payment", "Any payment"],
      ["In the app", "All", "All in the app"],
      ["In the app", "Card", "Card, in the app"],
      ["In the app", "PayNow", "PayNow, in the app"],
      ["Outside the app", "All", "All outside the app"],
      ["Outside the app", "PayNow", "PayNow, outside the app"],
      ["Outside the app", "Cash", "Cash, outside the app"],
      ["Outside the app", "Bank transfer", "Bank transfer, outside the app"],
      ["Outside the app", "Card", "Card, outside the app"],
    ],
  );
  assert.ok(!JSON.stringify(seen).includes("Stripe"));
  const ask = (paid: string) => {
    const { through, method } = toLedger({ ...NO_FILTER, paid });
    return [through, method];
  };
  assert.deepEqual(["in_app", "in_app:card", "outside", "outside:bank_transfer"].map(ask), [["in_app", ""], ["in_app", "card"], ["outside", ""], ["outside", "bank_transfer"]]);
});

test("FIN-161 a card outside the app is offered unless the studio is known never to have taken one", () => {
  const offers = (known: boolean | undefined, chosen = "") => paidOptions(known, chosen).some((o) => o.value === "outside:card");
  assert.deepEqual([offers(true), offers(undefined), offers(false), offers(false, "outside:card")], [true, true, false, true]);
});

test("FIN-163 what narrows the list and is no choice is named, in words of its own, and what is a choice is not", () => {
  const says = (search: string) => unlisted(parseReportFilter(`?tab=report&${search}`));
  for (const chosen of ["", "show=sales", "show=sales&type=category:merch", "show=pay", "needs_pay=1", "paid=in_app:card", "paid=outside"]) {
    assert.deepEqual(says(chosen), { what: null, paid: null }, chosen);
  }
  // A line of the summary each.
  assert.equal(says("paid=stripe").paid, "Stripe payment");
  assert.equal(says("paid=not_stripe").paid, "Non-Stripe payment");
  assert.equal(says("paid=not_stripe:paynow").paid, "PayNow (non-Stripe)");
  assert.equal(says("paid=not_recorded").paid, "Not recorded");
  // Addresses from when these were choices, and the summary's own of before.
  assert.equal(says("show=customers").what, "Sales and refunds");
  assert.deepEqual(says("show=customers&paid=not_stripe"), { what: null, paid: "Non-Stripe payment" });
  assert.equal(says("type=type:credit").what, "Credit");
  assert.equal(says("show=sales&type=type:credit").what, "Credit, Sales only");
  assert.equal(says("type=pay:workshop").what, "Workshop pay");
  assert.equal(says("type=category:classes").what, "Classes, free ones too");
  assert.equal(says("paid=card").paid, "Card");
  assert.equal(says("paid=gift").paid, "Gift");
});

test("FIN-143 the Staff filter goes on naming the instructor the summary opened it on", () => {
  const staff = [{ id: "s-1", name: "Jo", left: true, has_sales: false }];
  const names = (chosen: string) => staffOptions(staff, chosen, (id) => (id === ANYA ? "Anya" : undefined)).map((o) => o.label);
  assert.ok(!names("").includes("Jo"), "left, with no sales");
  assert.equal(names("s-1").at(-1), "Jo");
  assert.equal(names(ANYA).at(-1), "Anya");
  assert.equal(names("customer").filter((n) => n === "Self-purchase").length, 1);
  assert.equal(names("")[0], "Any staff");
});
