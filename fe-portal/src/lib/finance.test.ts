import test from "node:test";
import assert from "node:assert";
import {
  NO_ENTITY,
  UNATTRIBUTED,
  createManualEntry,
  downloadFinanceCsv,
  entityFilterOptions,
  fetchFinance,
  fetchFinanceOverview,
  parseFinancePeriod,
  parseFinanceTab,
  payChangedTo,
  saveInstructorPay,
  type FinanceRow,
} from "./finance";
import { ApiError, type Api } from "./api";

const SG = "Asia/Singapore";

// Captures the one request the module makes — no session, no React.
function spyApi(seen: { path?: string; query?: unknown; body?: unknown }): Api {
  return {
    get: async (path: string, query?: unknown) => {
      seen.path = path;
      seen.query = query;
      return { profit_sgd: 0 };
    },
    patch: async (path: string, body?: unknown) => {
      seen.path = path;
      seen.body = body;
      return {};
    },
  } as unknown as Api;
}

const row = (p: Partial<FinanceRow>): FinanceRow => ({
  kind: "instructor_pay",
  type: "class",
  id: "sess-1",
  occurred_at: "2026-06-01T02:00:00.000Z",
  ends_at: null,
  variant: "Hatha",
  user_name: "Anya",
  location_id: null,
  location_name: null,
  unattributed: true,
  list_price_sgd: null,
  paid_sgd: null,
  discount_sgd: null,
  promo_code: null,
  refunded: false,
  complimentary: false,
  instructor_id: "i-1",
  instructor_name: "Anya",
  pay_sgd: null,
  unpriced: true,
  pay_kind: "class",
  class_type_id: "ct-1",
  session_type: null,
  duration_minutes: 60,
  editable: true,
  ...p,
});

// "All types" / "All locations" are empty strings in the pickers; sending one as
// a filter is a 400 from the enum/uuid validators, not an unfiltered list. The
// search box is trimmed for the same reason — a box holding only spaces is empty.
test("unset filters are omitted, not sent blank", async () => {
  const seen: { query?: unknown } = {};
  await fetchFinance(spyApi(seen), SG, {
    type: "",
    q: "   ",
    location: "",
    range: null,
  });
  assert.deepStrictEqual(seen.query, {
    type: undefined,
    q: undefined,
    location: undefined,
    needs_pay: undefined,
    from: undefined,
    to: undefined,
  });
});

// Unattributed is a real filter value, not the absence of one — it must survive
// the same "empty means all" trimming that drops a blank Location.
test("the Unattributed bucket is sent as a value", async () => {
  const seen: { query?: unknown } = {};
  await fetchFinance(spyApi(seen), SG, { location: UNATTRIBUTED, range: null });
  assert.strictEqual((seen.query as { location?: string }).location, UNATTRIBUTED);
});

test("FIN-149 an answer from a backend of before these figures is a failed read, never figures that are not there", async () => {
  const old = { get: async () => ({ rows: [], totals: { net_sgd: 10 }, in_sgd: 10, out_sgd: 0, members: { active: 1, joined: 0 }, classes: [] }) } as unknown as Api;
  await assert.rejects(fetchFinance(old, SG, { range: null }), /without its figures/);
  await assert.rejects(fetchFinanceOverview(old, SG, null), /without its figures/);
});

test("FIN-130 through Stripe or not is sent beside the method, and a blank one is omitted", async () => {
  const seen: { query?: unknown } = {};
  await fetchFinance(spyApi(seen), SG, { through: "not_stripe", method: "paynow", side: "customers", range: null });
  const { through, method, side } = seen.query as Record<string, string>;
  assert.deepStrictEqual({ through, method, side }, { through: "not_stripe", method: "paynow", side: "customers" });

  await fetchFinance(spyApi(seen), SG, { through: "", range: null });
  assert.ok(!("through" in (seen.query as object)));
});

// The Entity is the one filter that narrows the summary as well as the table, so
// the same value has to reach all three reads. "none" is a value, like
// Unattributed; a blank one (the picker's "All entities") is not sent.
test("FIN-65 the Entity filter is sent to the ledger, the overview and the export alike, and a blank one is omitted", async () => {
  const ledger: { path?: string; query?: unknown } = {};
  const summary: { path?: string; query?: unknown } = {};
  await fetchFinance(spyApi(ledger), SG, { entity: NO_ENTITY, range: null });
  await fetchFinanceOverview(spyApi(summary), SG, null, NO_ENTITY);
  assert.strictEqual((ledger.query as { entity?: string }).entity, "none");
  assert.strictEqual((summary.query as { entity?: string }).entity, "none");
  assert.strictEqual(summary.path, "/portal/admin/finance/overview");

  const live: { query?: unknown } = {};
  await fetchFinanceOverview(spyApi(live), SG, null, "e-1");
  assert.strictEqual((live.query as { entity?: string }).entity, "e-1");

  const blank: { query?: unknown } = {};
  const blankOverview: { query?: unknown } = {};
  await fetchFinance(spyApi(blank), SG, { entity: "", range: null });
  await fetchFinanceOverview(spyApi(blankOverview), SG, null, "");
  assert.ok(!("entity" in (blank.query as object)));
  assert.ok(!("entity" in (blankOverview.query as object)));
});

test("FIN-78 the CSV is saved as the bytes the backend sent, its byte-order mark included, for the filters on screen", async t => {
  const seen: { url?: string; saved?: Blob; name?: string } = {};
  const link = { href: "", download: "", click: () => void (seen.name = link.download), remove: () => {} };
  const page = globalThis as { document?: unknown };
  const documentBefore = page.document;
  page.document = { createElement: () => link, body: { appendChild: () => {} } };
  t.after(() => {
    page.document = documentBefore;
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    seen.url = url;
    return new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x64, 0x61, 0x74, 0x65]));
  });
  t.mock.method(URL, "createObjectURL", (blob: Blob) => {
    seen.saved = blob;
    return "blob:finance";
  });

  await downloadFinanceCsv(async () => "token", SG, {
    type: "",
    entity: NO_ENTITY,
    range: { from: "2026-08-01", to: "2026-08-31" },
  });

  assert.deepStrictEqual(
    [...new Uint8Array(await seen.saved!.arrayBuffer())],
    [0xef, 0xbb, 0xbf, 0x64, 0x61, 0x74, 0x65],
  );
  assert.strictEqual(seen.name, "finance-2026-08-01-to-2026-08-31.csv");
  const url = new URL(seen.url!);
  assert.ok(url.pathname.endsWith("/portal/admin/finance/export"), url.pathname);
  assert.deepStrictEqual(Object.fromEntries(url.searchParams), {
    from: "2026-07-31T16:00:00.000Z",
    to: "2026-08-31T15:59:59.999Z",
    entity: "none",
  });
});

test("FIN-65 the Entity filter offers each Entity and the rows filed under none", () => {
  const entities = [
    { id: "e-1", name: "Yoga" },
    { id: "e-2", name: "Pilates" },
  ];
  assert.deepStrictEqual(entityFilterOptions(entities), [
    { value: "e-1", label: "Yoga" },
    { value: "e-2", label: "Pilates" },
    { value: NO_ENTITY, label: "No entity" },
  ]);
});

test("needs-pay is only sent when it is on", async () => {
  const on: { query?: unknown } = {};
  const off: { query?: unknown } = {};
  await fetchFinance(spyApi(on), SG, { needsPay: true, range: null });
  await fetchFinance(spyApi(off), SG, { needsPay: false, range: null });
  assert.strictEqual((on.query as { needs_pay?: string }).needs_pay, "true");
  assert.strictEqual((off.query as { needs_pay?: string }).needs_pay, undefined);
});

// Finance flattens class/PT/workshop pay into one display kind; the write has to
// find its way back to the right table, and it uses what the backend said rather
// than guessing from the row's other fields.
test("a pay edit routes by the kind the backend supplied", async () => {
  for (const kind of ["class", "pt", "workshop", "manual"] as const) {
    const seen: { path?: string } = {};
    await saveInstructorPay(spyApi(seen), row({ pay_kind: kind }), 50);
    assert.strictEqual(seen.path, `/portal/admin/finance/pay/${kind}/sess-1`);
  }
});

// A session with supporting instructors has several pay rows sharing one id;
// omitting the instructor would silently reprice the main one instead.
test("a pay edit names the instructor whose row it is", async () => {
  const seen: { body?: unknown } = {};
  await saveInstructorPay(spyApi(seen), row({ instructor_id: "i-9" }), 50);
  assert.deepStrictEqual(seen.body, { instructor_pay_sgd: 50, instructor_id: "i-9" });
});

// Clearing is a real edit — it puts the session back to Unpriced.
test("clearing pay sends null, not a missing field", async () => {
  const seen: { body?: unknown } = {};
  await saveInstructorPay(spyApi(seen), row({}), null);
  assert.strictEqual((seen.body as { instructor_pay_sgd: number | null }).instructor_pay_sgd, null);
});

// A purchase or a Refund carries no pay. Reaching this would mean the screen
// rendered an edit box on the payment provider's record.
test("a row with no pay kind refuses to be saved", () => {
  assert.throws(
    () => saveInstructorPay(spyApi({}), row({ kind: "purchase", pay_kind: null }), 10),
    /carries no pay to edit/,
  );
});

// ── The Needs-pay filter and the period live in the URL ──────────────
const MONTH = { from: "2026-10-01", to: "2026-10-15" };

test("ATN-106 a bell link opens Finance over its date range", () => {
  assert.deepEqual(parseFinancePeriod("?needs_pay=1&from=2026-09-01&to=2026-10-15", MONTH), { from: "2026-09-01", to: "2026-10-15" });
});

test("a bare Finance URL keeps today's default: this month", () => {
  assert.deepEqual(parseFinancePeriod("", MONTH), MONTH);
});

test("a malformed range falls back to the default rather than querying nonsense", () => {
  assert.deepEqual(parseFinancePeriod("?from=soon&to=2026-10-15&needs_pay=1", MONTH), MONTH);
});

test("an empty from and to is All time", () => {
  assert.equal(parseFinancePeriod("?from=&to=", MONTH), null);
});

test("FIN-92 a bell link and the older tabs' addresses open on Report, and any other on Summary", () => {
  assert.equal(parseFinanceTab("?needs_pay=1&from=2026-09-01&to=2026-10-15"), "report");
  for (const tab of ["report", "pay", "transactions"]) assert.equal(parseFinanceTab(`?tab=${tab}`), "report");
  assert.equal(parseFinanceTab(""), "summary");
  assert.equal(parseFinanceTab("?tab=profit"), "summary");
});

test("FIN-141 the order on screen is sent with the filters, to the list and the export alike", async () => {
  const seen: { query?: unknown } = {};
  await fetchFinance(spyApi(seen), SG, { sort: { by: "amount", down: true }, category: "classes", range: null });
  const { sort, dir, category } = seen.query as Record<string, string>;
  assert.deepStrictEqual({ sort, dir, category }, { sort: "amount", dir: "desc", category: "classes" });
});

test("FIN-86 the side of the money is sent when one is chosen", async () => {
  const seen: { query?: unknown } = {};
  await fetchFinance(spyApi(seen), SG, { side: "discounted", range: null });
  assert.equal((seen.query as { side?: string }).side, "discounted");
  await fetchFinance(spyApi(seen), SG, { side: "", range: null });
  assert.ok(!("side" in (seen.query as object)));
});

test("PAYR-24 a pay edit sends the amount it was made against, and a refusal hands back the one stored", async () => {
  const seen: { body?: unknown } = {};
  await saveInstructorPay(spyApi(seen), row({ pay_sgd: 40 }), 50, 40);
  assert.deepEqual(seen.body, { instructor_pay_sgd: 50, instructor_id: "i-1", expected_pay_sgd: 40 });
  await saveInstructorPay(spyApi(seen), row({}), 50, null);
  assert.equal((seen.body as { expected_pay_sgd: number | null }).expected_pay_sgd, null, "no amount yet is an answer too");

  assert.equal(payChangedTo(new ApiError(409, { error: "pay_changed", current_pay_sgd: 65 })), 65);
  assert.equal(payChangedTo(new ApiError(409, { error: "pay_changed", current_pay_sgd: null })), null);
  assert.equal(payChangedTo(new ApiError(409, { error: "instructor_not_assigned" })), undefined);
  assert.equal(payChangedTo(new Error("offline")), undefined);
});

test("TEN-135 the Finance period is sent as the studio's midnights, and a manual entry's day is the studio's midnight of it", async () => {
  const range = { from: "2026-08-12", to: "2026-08-12" };
  const sydney: { query?: unknown } = {};
  await fetchFinance(spyApi(sydney), "Australia/Sydney", { range });
  assert.deepStrictEqual(
    { from: (sydney.query as { from?: string }).from, to: (sydney.query as { to?: string }).to },
    { from: "2026-08-11T14:00:00.000Z", to: "2026-08-12T13:59:59.999Z" },
  );
  const singapore: { query?: unknown } = {};
  await fetchFinance(spyApi(singapore), SG, { range });
  assert.strictEqual((singapore.query as { from?: string }).from, "2026-08-11T16:00:00.000Z");
  assert.strictEqual((singapore.query as { to?: string }).to, "2026-08-12T15:59:59.999Z");

  const posted: { body?: unknown } = {};
  const api = {
    post: async (_path: string, body?: unknown) => {
      posted.body = body;
      return {};
    },
  } as unknown as Api;
  await createManualEntry(api, {
    instructorId: "i-1",
    amountSgd: 40,
    label: "Cover",
    day: "2026-08-12",
    timezone: "Australia/Sydney",
  });
  assert.strictEqual((posted.body as { entry_date: string }).entry_date, "2026-08-11T14:00:00.000Z");
  await createManualEntry(api, { instructorId: "i-1", amountSgd: 40, label: "Cover", day: "2026-08-12", timezone: SG });
  assert.strictEqual((posted.body as { entry_date: string }).entry_date, "2026-08-11T16:00:00.000Z");
});
