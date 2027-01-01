import test from "node:test";
import assert from "node:assert/strict";
import type { FinanceRow } from "./finance";
import { amountOf, byDay, byInstructor, cameBack, manualEntryAdded, pastMonthNotice, readOnlyNote, refundsLine,signedSgd, spanOf, whatFor } from "./finance-view";

const pay = (id: string, who: string, paySgd: number | null, more: Partial<FinanceRow> = {}): FinanceRow => ({
  kind: "instructor_pay",
  type: "class",
  id,
  occurred_at: "2026-12-10T02:00:00.000Z",
  ends_at: null,
  variant: "Hatha",
  user_name: who,
  location_id: null,
  location_name: null,
  unattributed: true,
  list_price_sgd: null,
  paid_sgd: null,
  discount_sgd: null,
  promo_code: null,
  refunded: false,
  complimentary: false,
  instructor_id: `i-${who}`,
  instructor_name: who,
  pay_sgd: paySgd,
  unpriced: paySgd === null,
  pay_kind: "class",
  class_type_id: null,
  session_type: null,
  duration_minutes: 60,
  editable: true,
  ...more,
});

const totals = [{ instructor_id: "i-Anya", instructor_name: "Anya", total_sgd: 90.5, session_count: 2 }];

test("FIN-90 instructors with an amount missing come first, and each one's total is the backend's", () => {
  const rows = [
    pay("1", "Anya", 40),
    pay("2", "Cleo", null),
    pay("3", "Bodhi", null),
    pay("4", "Cleo", null),
    pay("5", "Anya", 50.5, { kind: "manual", pay_kind: "manual", type: "manual" }),
  ];
  const groups = byInstructor(rows, totals);
  assert.deepEqual(
    groups.map((g) => [g.name, g.toSet, g.sessions, g.manual, g.totalSgd]),
    [
      ["Cleo", 2, 2, 0, 0],
      ["Bodhi", 1, 1, 0, 0],
      ["Anya", 0, 1, 1, 90.5],
    ],
  );
});

test("FIN-90 pricing somebody's last session leaves everyone where they were", () => {
  const order = ["i-Cleo", "i-Bodhi", "i-Anya"];
  const rows = [pay("1", "Anya", 40), pay("2", "Cleo", 60), pay("3", "Bodhi", null), pay("9", "Dara", null)];
  assert.deepEqual(byInstructor(rows, totals, order).map((g) => g.name), ["Cleo", "Bodhi", "Anya", "Dara"]);
});

test("FIN-91 transactions are grouped under the studio's day, not the browser's or UTC's", () => {
  const rows = [
    pay("1", "Anya", 1, { occurred_at: "2026-12-10T16:30:00.000Z" }),
    pay("2", "Anya", 1, { occurred_at: "2026-12-10T15:30:00.000Z" }),
    pay("3", "Anya", 1, { occurred_at: "2026-12-09T23:00:00.000Z" }),
  ];
  assert.deepEqual(
    byDay("Asia/Singapore", rows).map((d) => [d.day, d.rows.map((r) => r.id)]),
    [
      ["2026-12-11", ["1"]],
      ["2026-12-10", ["2", "3"]],
    ],
  );
  assert.equal(byDay("America/New_York", rows).length, 2);
});

test("FIN-91 a refund says what was refunded, and nothing where the backend does not say", () => {
  assert.equal(whatFor(pay("1", "Mia", null, { kind: "refund", variant: null, refund_of: "Bundle of 10" })), "Bundle of 10");
  assert.equal(whatFor(pay("1", "Mia", null, { kind: "refund", variant: "Part refund", refund_of: "Bundle of 10" })), "Part refund, Bundle of 10");
  assert.equal(whatFor(pay("1", "Mia", null, { kind: "refund", variant: null })), null);
});

test("FIN-107 a refund reads as money out, and one that came back to the studio as money in", () => {
  const refund = (paidSgd: number, variant: string | null) =>
    pay("1", "Mia", null, { kind: "refund", type: "refund", variant, refund_of: "Bundle of 10", paid_sgd: paidSgd, pay_kind: null });
  const went = refund(-100, null);
  const back = refund(100, "Refund failed");
  assert.deepEqual([amountOf(went), cameBack(went)], [-100, false]);
  assert.deepEqual([amountOf(back), cameBack(back)], [100, true]);
  assert.equal(whatFor(back), "Refund failed, Bundle of 10");
  assert.deepEqual([amountOf(pay("2", "Anya", 40)), cameBack(pay("2", "Anya", 40))], [-40, false]);
  assert.equal(amountOf(pay("2", "Anya", null)), null);
});

test("FIN-107 the statement's Refunds line adds to Net in a month more came back than went", () => {
  assert.deepEqual(refundsLine(80), { amount: -80, hint: "On the day the money went back" });
  assert.deepEqual(refundsLine(-100), { amount: 100, hint: "More came back to you than you returned" });
});

test("FIN-113 a payment's or refund's panel says it can't be edited here, and a pay row's does not", () => {
  const money = (kind: FinanceRow["kind"]) => pay("1", "Mia", null, { kind, paid_sgd: 100, pay_kind: null, editable: false });
  for (const kind of ["purchase", "addon", "merch", "refund"] as const) {
    assert.match(readOnlyNote(money(kind))!, /^Payments and refunds can't be edited here\. /);
  }
  // All but who processed a sale, where the backend says who did.
  const processed_by = { by: "customer" as const, staff_id: null, name: "Mia", sale: { of: "purchase", id: "s" } };
  assert.match(readOnlyNote({ ...money("merch"), processed_by })!, /Only who processed a sale can be changed\.$/);
  assert.doesNotMatch(readOnlyNote({ ...money("refund"), processed_by })!, /can be changed/);
  assert.equal(readOnlyNote(pay("2", "Anya", 40)), null);
  assert.equal(readOnlyNote(pay("3", "Anya", 40, { kind: "manual", pay_kind: "manual" })), null);
});

test("PAYR-30 pay in a month that is over comes with a notice that its figures will change", () => {
  const today = "2026-12-30";
  assert.equal(pastMonthNotice({ from: "2026-12-01", to: "2026-12-30" }, today), null);
  assert.match(pastMonthNotice({ from: "2026-11-01", to: "2026-11-30" }, today)!, /changes the November figures/);
  assert.match(pastMonthNotice({ from: "2025-11-01", to: "2025-11-30" }, today)!, /changes the November 2025 figures/);
  assert.match(pastMonthNotice({ from: "2026-11-24", to: "2026-12-30" }, today)!, /past months/);
  assert.match(pastMonthNotice(null, today)!, /past months/);
});

test("PAYR-31 a manual entry that will not be on screen says when it will", () => {
  const today = "2026-12-30";
  const month = { from: "2026-12-01", to: "2026-12-30" };
  assert.equal(manualEntryAdded("2026-12-15", month, today), "Pay entry added");
  assert.match(manualEntryAdded("2027-01-05", month, today), /appears in Finance on 5 January 2027/);
  assert.match(manualEntryAdded("2027-01-05", null, today), /5 January 2027/);
  assert.match(manualEntryAdded("2026-11-15", month, today), /under 15 November, outside the period shown/);
});

test("the period reads as its dates, and a statement's minus is a minus", () => {
  const today = "2026-12-30";
  assert.equal(spanOf({ from: "2026-12-01", to: "2026-12-30" }, today), "1 to 30 Dec");
  assert.equal(spanOf({ from: "2026-11-28", to: "2026-12-04" }, today), "28 Nov to 4 Dec");
  assert.equal(spanOf({ from: "2026-12-30", to: "2026-12-30" }, today), "30 Dec");
  assert.equal(spanOf({ from: "2025-12-28", to: "2026-01-04" }, today), "28 Dec 2025 to 4 Jan 2026");
  assert.equal(spanOf({ from: "2025-11-01", to: "2025-11-30" }, today), "1 to 30 Nov 2025");
  assert.equal(spanOf(null, today), null);
  assert.equal(signedSgd(-65), "−S$65");
  assert.equal(signedSgd(0), "S$0");
});
