import test from "node:test";
import assert from "node:assert/strict";
import type { FinanceRow } from "./finance";
import { amountOf, cameBack, customerHref, figuresMoved, inPlace, itemHref, manualEntryAdded, pageShown, paidLine, paidThroughText, paidWhere, paidWith, pastMonthNotice, rowKey, signedSgd, staffHref, staffLine, staffOf, staffRole, typeOf, whatFor, whenOf } from "./finance-view";

test("FIN-169 a change of pay says what it did to Instructor pay and Profit, and nothing where it moved neither", () => {
  const was = { instructor_pay_sgd: 300, profit_sgd: 50 };
  assert.equal(figuresMoved(was, { instructor_pay_sgd: 380, profit_sgd: -30 }), "Instructor pay S$380.00, Profit −S$30.00");
  assert.equal(figuresMoved(was, { ...was }), "");
  assert.equal(figuresMoved(null, was), "", "there were none to move");
});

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

test("FIN-167 a row leads to what it is for, its customer and its staff, and nowhere for what has no page", () => {
  const row = (more: Partial<FinanceRow>) => pay("s1", "Anya", 40, more);
  const sale = (more: Partial<FinanceRow>) => row({ kind: "purchase", pay_kind: null, instructor_id: null, instructor_name: null, client_id: "c1", ...more });
  assert.equal(itemHref(row({ pay_kind: "class" })), "/admin/schedule/class/s1");
  assert.equal(itemHref(row({ pay_kind: "pt" })), "/admin/schedule/pt/s1");
  assert.equal(itemHref(row({ pay_kind: "workshop" })), "/admin/schedule/workshop/s1/edit");
  assert.equal(itemHref(row({ pay_kind: "manual" })), null);
  assert.equal(itemHref(sale({ kind: "workshop_ticket", workshop_id: "w1" })), "/admin/schedule/workshop/w1/edit");
  assert.equal(itemHref(sale({})), null);

  assert.equal(customerHref(sale({})), "/admin/customers/c1");
  assert.equal(customerHref(sale({ client_id: null })), null, "deleted since");
  assert.equal(customerHref(row({})), null, "an instructor is no customer");

  const soldBy = (by: "staff" | "customer" | "not_set", staff_id: string | null) => sale({ processed_by: { by, staff_id, name: "Jo", sale: { of: "purchase", id: "p1" } } });
  assert.equal(staffHref(row({})), "/admin/staff?staff=i-Anya");
  assert.equal(staffHref(soldBy("staff", "u1")), "/admin/staff?staff=u1");
  assert.equal(staffHref(soldBy("customer", null)), null);
  assert.equal(staffHref(soldBy("not_set", null)), null);
});

test("FIN-90 an amount typed in one row leaves every row where it was, and one just given an amount stays to be undone", () => {
  const shown = [pay("1", "Anya", 40), pay("2", "Cleo", null), pay("3", "Bodhi", null)];
  const now = [pay("3", "Bodhi", null), pay("1", "Anya", 45), pay("9", "Dara", null)];
  const ids = (keep: string[]) => inPlace(shown, now, new Set(keep)).map((r) => [r.id, r.pay_sgd]);
  assert.deepEqual(ids([]), [["1", 45], ["3", null], ["9", null]]);
  assert.deepEqual(ids([rowKey(shown[1]!)]), [["1", 45], ["2", null], ["3", null], ["9", null]]);
});

test("FIN-165 a page past the rows held waits on the last one there are rows for, and turns once they are in", () => {
  const at = (asked: number, held: number, count: number, pageSize = 25) => pageShown({ asked, pageSize, held, count });
  assert.equal(at(4, 100, 1410), 4);
  assert.equal(at(5, 100, 1410), 4);
  assert.equal(at(5, 1410, 1410), 5);
  assert.equal(at(99, 1410, 1410), 57, "past the end is the last page");
  assert.equal(at(2, 100, 1410, 75), 1, "half a page is no page while the rest is on its way");
  assert.equal(at(2, 90, 90, 75), 2);
  assert.equal(at(1, 0, 0), 1);
});

test("FIN-91 a row is under the studio's day, not the browser's or UTC's, with the year when it is another", () => {
  const late = pay("1", "Anya", 1, { occurred_at: "2026-12-10T16:30:00.000Z" });
  assert.deepEqual(whenOf("Asia/Singapore", late, "2026-12-30"), { day: "11 Dec", time: "12:30am" });
  assert.deepEqual(whenOf("America/New_York", late, "2026-12-30"), { day: "10 Dec", time: "11:30am" });
  assert.equal(whenOf("Asia/Singapore", late, "2027-01-02").day, "11 Dec 2026");
  // Extra pay is of a day, and its midnight is no time anybody chose.
  assert.equal(whenOf("Asia/Singapore", { ...late, pay_kind: "manual" }, "2026-12-30").time, null);
});

test("FIN-143 pay is never mistaken for a sale, and is the instructor's under Staff", () => {
  const sale = pay("1", "Mia", null, { kind: "workshop_ticket", type: "workshop", pay_kind: null, instructor_name: null });
  const processed_by = { by: "staff" as const, staff_id: "s", name: "Jo", sale: { of: "purchase", id: "p" } };
  assert.equal(typeOf(sale), "Workshop");
  assert.equal(typeOf(pay("2", "Anya", 90, { type: "workshop", pay_kind: "workshop" })), "Workshop pay");
  assert.equal(typeOf(pay("3", "Anya", 90)), "Class pay");
  assert.equal(typeOf(pay("4", "Anya", 90, { type: "pt_session", pay_kind: "pt", session_type: "2on1" })), "PT session pay, 2-on-1");
  assert.equal(typeOf(pay("5", "Anya", 30, { type: "manual", pay_kind: "manual" })), "Extra pay");
  assert.equal(typeOf(pay("6", "Anya", -30, { type: "manual", pay_kind: "manual" })), "Deduction");
  assert.equal(staffOf({ ...sale, processed_by }), "Jo");
  assert.equal(staffOf(pay("3", "Anya", 90)), "Anya");
});

test("FIN-130 a sale says how it was paid, and how much each way where it was both", () => {
  const share = (through: "stripe" | "not_stripe", amount_sgd: number) => ({ through, method: null, amount_sgd });
  assert.equal(paidThroughText({ paid_through: [share("stripe", 20)] }), "Through Stripe");
  assert.equal(paidThroughText({ paid_through: [share("not_stripe", -20)] }), "Not through Stripe");
  assert.equal(paidThroughText({ paid_through: [share("stripe", 0.1), share("stripe", 0.2), share("not_stripe", 5)] }), "S$0.30 through Stripe, S$5.00 not");
  assert.equal(paidThroughText({ paid_through: [] }), null);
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

test("PAYR-30 pay in a month that is over comes with a notice that its figures will change", () => {
  const today = "2026-12-30";
  assert.equal(pastMonthNotice({ from: "2026-12-01", to: "2026-12-30" }, today), null);
  assert.match(pastMonthNotice({ from: "2026-11-01", to: "2026-11-30" }, today)!, /changes the November figures/);
  assert.match(pastMonthNotice({ from: "2025-11-01", to: "2025-11-30" }, today)!, /changes the November 2025 figures/);
  assert.match(pastMonthNotice({ from: "2026-11-24", to: "2026-12-30" }, today)!, /past months/);
  assert.match(pastMonthNotice(null, today)!, /past months/);
});

test("PAYR-31 extra pay that will not be on screen says when it will", () => {
  const today = "2026-12-30";
  const month = { from: "2026-12-01", to: "2026-12-30" };
  assert.equal(manualEntryAdded("2026-12-15", month, today), "Added");
  assert.match(manualEntryAdded("2027-01-05", month, today), /appears in Finance on 5 January 2027/);
  assert.match(manualEntryAdded("2027-01-05", null, today), /5 January 2027/);
  assert.match(manualEntryAdded("2026-11-15", month, today), /under 15 November, outside the period shown/);
});

test("a statement's minus is a minus, and money is to the cent", () => {
  assert.equal(signedSgd(-65), "−S$65.00");
  assert.equal(signedSgd(0), "S$0.00");
  assert.equal(signedSgd(1234.5), "S$1,234.50");
});

test("FIN-155 a sale was sold by somebody, a session was taught by its instructor, and extra pay was neither", () => {
  const sold = (by: "customer" | "staff" | "not_set", name: string) => ({ pay_kind: null, instructor_name: null, processed_by: { by, staff_id: null, name, sale: { of: "purchase", id: "p" } } });
  const paid = (pay_kind: "class" | "pt" | "workshop" | "manual") => ({ pay_kind, instructor_name: "Anya", processed_by: null });
  assert.deepEqual([staffRole(sold("staff", "Jo")), staffLine(sold("staff", "Jo"))], ["Sold by", "Sold by Jo"]);
  for (const kind of ["class", "pt", "workshop"] as const) assert.deepEqual([staffRole(paid(kind)), staffLine(paid(kind))], ["Taught by", "Taught by Anya"], kind);
  assert.deepEqual([staffRole(paid("manual")), staffLine(paid("manual"))], ["Instructor", "Instructor Anya"]);
  assert.equal(staffLine(sold("not_set", "Not set")), "Sold by Not set");
});

test("FIN-156 a sale the customer made themselves is a self-purchase, and never says their name again", () => {
  const own = { pay_kind: null, instructor_name: null, processed_by: { by: "customer" as const, staff_id: null, name: "Ada", sale: { of: "purchase", id: "p" } } };
  assert.deepEqual([staffOf(own), staffLine(own)], ["Self-purchase", "Self-purchase"]);
});

test("FIN-161 a row says what it was paid with and where, and nothing where nothing was paid", () => {
  const paid = { paid_through: [{ through: "not_stripe" as const, method: null, amount_sgd: 5 }] };
  assert.equal(paidLine({ ...paid, method_label: "PayNow", paid_where: "in_app" }), "PayNow, in the app");
  assert.equal(paidLine({ ...paid, method_label: "Visa ··4242 + Cash", paid_where: "both" }), "Visa ··4242 + Cash, in the app and outside");
  assert.equal(paidLine({ ...paid, method_label: null, paid_where: "outside" }), "Not recorded, outside the app");
  assert.deepEqual([paidWith({ method_label: "Gift", paid_through: [] }), paidWhere({ paid_where: null })], ["Gift", null]);
  assert.equal(paidLine({ method_label: null, paid_through: [], paid_where: null }), null);
  // A backend from before it says where: the method alone.
  assert.equal(paidLine({ ...paid, method_label: "PayNow" }), "PayNow");
});
