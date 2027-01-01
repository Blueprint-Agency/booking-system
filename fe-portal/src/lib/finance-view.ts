/**
 * How Finance arranges and words what the backend sent. It groups and counts
 * rows and never adds money up: every amount on the screen is one the backend
 * computed (be/src/services/finance/totals.ts).
 */
import type { DateRange } from "./date-range";
import type { FinanceInstructorTotal, FinanceRow } from "./finance";
import { formatPlainDay, formatSgd } from "./formatters";
import { localDay } from "./local-day";
import { startOfMonth } from "./studio-time";

/** A row's own key: a session paying several people lists them all under one id. */
export const rowKey = (r: Pick<FinanceRow, "kind" | "id" | "instructor_id">) =>
  `${r.kind}:${r.id}:${r.instructor_id ?? ""}`;

/** Money with a real minus sign, as a statement prints it. */
export const signedSgd = (amount: number) => `${amount < 0 ? "−" : ""}${formatSgd(Math.abs(amount))}`;

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export interface InstructorGroup {
  id: string;
  name: string;
  rows: FinanceRow[];
  sessions: number;
  manual: number;
  /** Sessions with no amount yet. */
  toSet: number;
  /** What they are owed, from the backend; nothing priced yet is nothing owed. */
  totalSgd: number;
}

/**
 * Pay rows by whom they pay: anyone with an amount missing first, most first,
 * then by name. With `order` (the ids as they stood), people keep their places
 * and only newcomers are sorted in at the end, so pricing somebody's last
 * session does not move them out from under the cursor.
 */
export function byInstructor(
  rows: readonly FinanceRow[],
  totals: readonly FinanceInstructorTotal[],
  order: readonly string[] = [],
): InstructorGroup[] {
  const owed = new Map(totals.map((t) => [t.instructor_id, t.total_sgd]));
  const groups = new Map<string, InstructorGroup>();
  for (const r of rows) {
    const id = r.instructor_id ?? "";
    const g = groups.get(id) ?? {
      id,
      name: r.instructor_name ?? "Unknown",
      rows: [],
      sessions: 0,
      manual: 0,
      toSet: 0,
      totalSgd: owed.get(id) ?? 0,
    };
    g.rows.push(r);
    if (r.pay_kind === "manual") g.manual += 1;
    else g.sessions += 1;
    if (r.unpriced) g.toSet += 1;
    groups.set(id, g);
  }
  const place = new Map(order.map((id, i) => [id, i]));
  const placeOf = (g: InstructorGroup) => place.get(g.id) ?? order.length;
  return [...groups.values()].sort(
    (a, b) => placeOf(a) - placeOf(b) || b.toSet - a.toSet || a.name.localeCompare(b.name),
  );
}

/** Rows under the studio's day each happened on, in the order they came. */
export function byDay(timezone: string, rows: readonly FinanceRow[]): { day: string; rows: FinanceRow[] }[] {
  const days: { day: string; rows: FinanceRow[] }[] = [];
  for (const r of rows) {
    const day = localDay(timezone, r.occurred_at);
    const last = days.at(-1);
    if (last?.day === day) last.rows.push(r);
    else days.push({ day, rows: [r] });
  }
  return days;
}

/** What a row was for, under the name of who it is with. A Refund says what it gave back, when known. */
export function whatFor(row: FinanceRow): string | null {
  return [row.variant, row.refund_of].filter(Boolean).join(", ") || null;
}

/** What the row did to the studio's money: a sale in, a refund or pay out. Null where pay is not set. */
export function amountOf(row: FinanceRow): number | null {
  if (row.pay_kind !== null) return row.pay_sgd === null ? null : 0 - row.pay_sgd;
  return row.paid_sgd;
}

/**
 * A Refund whose money is with the studio again: one the bank could not take, or
 * a dispute lost and then won. The backend lists it as a second Refund row with
 * a positive amount, whose Variant says which.
 */
export const cameBack = (row: FinanceRow) => row.kind === "refund" && (row.paid_sgd ?? 0) > 0;

/** Why a payment's or a refund's panel has nothing to press. Null on pay, which is edited in Finance. */
export const readOnlyNote = (row: FinanceRow): string | null =>
  row.pay_kind !== null
    ? null
    : `Payments and refunds can't be edited here. They show what was paid online or recorded by your staff.${
        row.kind === "refund" || !row.processed_by ? "" : " Only who processed a sale can be changed."
      }`;

/** The statement's Refunds line. The total is below zero in a month more came back than went. */
export const refundsLine = (refundsSgd: number) => ({
  amount: -refundsSgd,
  hint: refundsSgd < 0 ? "More came back to you than you returned" : "On the day the money went back",
});

/** "1 to 30 Dec", "28 Nov to 4 Dec", "14 Dec"; with the year when it is not `today`'s. Null for All time. */
export function spanOf(range: DateRange, today: string): string | null {
  if (!range) return null;
  const { from, to } = range;
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const thisYear = sameYear && to.slice(0, 4) === today.slice(0, 4);
  const end = formatPlainDay(to, thisYear ? "d MMM" : "d MMM yyyy");
  if (from === to) return end;
  const start = formatPlainDay(from, from.slice(0, 7) === to.slice(0, 7) ? "d" : sameYear ? "d MMM" : "d MMM yyyy");
  return `${start} to ${end}`;
}

/**
 * What an admin is told before changing pay in a month that is over: the
 * month's figures move. Null when the period is all this month's or later.
 */
export function pastMonthNotice(range: DateRange, today: string): string | null {
  const thisMonth = startOfMonth(today);
  if (range && range.from >= thisMonth) return null;
  const recorded = "Every change is recorded.";
  if (range && range.from.slice(0, 7) === range.to.slice(0, 7)) {
    const month = formatPlainDay(range.from, range.from.slice(0, 4) === today.slice(0, 4) ? "MMMM" : "MMMM yyyy");
    return `This is a past month. Changing an amount changes the ${month} figures. ${recorded}`;
  }
  return `This period reaches into past months. Changing an amount changes the figures of the month it is in. ${recorded}`;
}

/** What to say once a manual entry is saved, when it is not on the screen to be seen. */
export function manualEntryAdded(day: string, range: DateRange, today: string): string {
  const date = formatPlainDay(day, day.slice(0, 4) === today.slice(0, 4) ? "d MMMM" : "d MMMM yyyy");
  if (day > today) return `Pay entry saved. It is dated ahead, so it appears in Finance on ${date}.`;
  if (range && (day < range.from || day > range.to)) return `Pay entry saved under ${date}, outside the period shown.`;
  return "Pay entry added";
}
