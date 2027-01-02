import test from "node:test";
import assert from "node:assert/strict";
import { parseFinancePeriod, parseFinanceTab } from "./finance";
import { financeSearch, locationOptions, NEEDS_AMOUNT, NO_FILTER, PAID_OPTIONS, parseReportFilter, SHOW_OPTIONS, staffOptions, toLedger, TYPE_OPTIONS, unsetCount } from "./finance-report";

const MONTH = { from: "2026-12-01", to: "2026-12-31" };
const ANYA = "0a08f14d-d856-488a-9fed-cc4358b70401";

test("FIN-92 an address is read back as it was written: the tab, the period and every filter but the search", () => {
  const filters = [
    NO_FILTER,
    { ...NO_FILTER, show: "pay", by: ANYA },
    { ...NO_FILTER, show: NEEDS_AMOUNT },
    { ...NO_FILTER, show: "customers", type: "category:classes", paid: "not_stripe:cash", by: "not_set", location: ANYA },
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

test("FIN-130 no filter offers two choices of one value, and each starts on everything", () => {
  for (const options of [SHOW_OPTIONS, TYPE_OPTIONS, PAID_OPTIONS]) {
    assert.equal(options[0]!.value, "");
    assert.equal(new Set(options.map((o) => o.value)).size, options.length);
  }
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
