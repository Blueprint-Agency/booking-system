/**
 * How Finance arranges and words what the backend sent. It groups and counts
 * rows and never adds money up: every amount on the screen is one the backend
 * computed (be/src/services/finance/totals.ts).
 */
import type { DateRange } from "./date-range";
import { FINANCE_TYPE_LABEL, type FinanceOverview, type FinanceRow } from "./finance";
import { formatPlainDay, formatSgd, formatTime } from "./formatters";
import { localDay } from "./local-day";
import { sellerName } from "./processed-by";
import { startOfMonth } from "./studio-time";

/** A row's own key: a session paying several people lists them all under one id. */
export const rowKey = (r: Pick<FinanceRow, "kind" | "id" | "instructor_id">) =>
  `${r.kind}:${r.id}:${r.instructor_id ?? ""}`;

/** Money with a real minus sign, as a statement prints it. */
export const signedSgd = (amount: number) => `${amount < 0 ? "−" : ""}${formatSgd(Math.abs(amount), { cents: true })}`;

type PayAndProfit = Pick<FinanceOverview, "instructor_pay_sgd" | "profit_sgd">;

/** What a screen reader is told once a change of pay has moved the figures; nothing where it moved neither. */
export function figuresMoved(was: PayAndProfit | null, now: PayAndProfit): string {
  if (!was || (was.instructor_pay_sgd === now.instructor_pay_sgd && was.profit_sgd === now.profit_sgd)) return "";
  return `Instructor pay ${signedSgd(now.instructor_pay_sgd)}, Profit ${signedSgd(now.profit_sgd)}`;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** When a row happened, on the studio's clock: its day, with the year when it is not `today`'s, and its time where it has one. */
export function whenOf(timezone: string, row: Pick<FinanceRow, "occurred_at" | "pay_kind">, today: string): { day: string; time: string | null } {
  const day = localDay(timezone, row.occurred_at);
  return {
    day: formatPlainDay(day, day.slice(0, 4) === today.slice(0, 4) ? "d MMM" : "d MMM yyyy"),
    // Extra pay belongs to a day, and to no time of it.
    time: row.pay_kind === "manual" ? null : formatTime(timezone, row.occurred_at),
  };
}

/** The Type of a row. A workshop is a ticket sold and an instructor paid; an entry below zero takes pay back. */
export function typeOf(row: Pick<FinanceRow, "type" | "pay_kind" | "pay_sgd" | "session_type">): string {
  if (row.pay_kind === "workshop") return "Workshop pay";
  if (row.pay_kind === "manual" && (row.pay_sgd ?? 0) < 0) return "Deduction";
  const label = FINANCE_TYPE_LABEL[row.type];
  // 1-on-1 and 2-on-1 cost the studio different amounts, so the type says which.
  return row.type === "pt_session" && row.session_type ? `${label}, ${row.session_type === "2on1" ? "2-on-1" : "1-on-1"}` : label;
}

/** Who a row is down to: whoever sold it, and on instructor pay the instructor. */
export const staffOf = (row: Pick<FinanceRow, "processed_by" | "instructor_name">): string | null =>
  row.processed_by ? sellerName(row.processed_by) : row.instructor_name;

/** What they did. Extra pay and a deduction are for no teaching. */
export const staffRole = (row: Pick<FinanceRow, "pay_kind">): "Sold by" | "Taught by" | "Instructor" =>
  row.pay_kind === null ? "Sold by" : row.pay_kind === "manual" ? "Instructor" : "Taught by";

/** The two in one line: "Sold by Jo", "Taught by Anya". A self-purchase says it alone. */
export function staffLine(row: Pick<FinanceRow, "processed_by" | "instructor_name" | "pay_kind">): string | null {
  const name = staffOf(row);
  return name && row.processed_by?.by !== "customer" ? `${staffRole(row)} ${name}` : name;
}

/**
 * The rows as they stand after a change among them, each where it was, so an
 * amount typed in one never moves the next out from under the cursor. `keep` are
 * those to go on showing though the filter would drop them now: to be seen, and
 * undone.
 *
 * One made since is after them all, out of its place: put in it, it would push
 * every row below down by one, and the last of a page onto the next as well.
 */
export function inPlace(shown: readonly FinanceRow[], now: readonly FinanceRow[], keep: ReadonlySet<string>): FinanceRow[] {
  const fresh = new Map(now.map((r) => [rowKey(r), r]));
  const stayed = shown.flatMap((r) => {
    const key = rowKey(r);
    const is = fresh.get(key) ?? (keep.has(key) ? r : null);
    fresh.delete(key);
    return is ? [is] : [];
  });
  return [...stayed, ...fresh.values()];
}

/**
 * The page of the list to show. A list is first read only as far as its opening
 * pages: `held` of its `count` rows. A page past those stays the one asked for,
 * and the last one there are rows for is shown until the rest are in.
 */
export function pageShown({ asked, pageSize, held, count }: { asked: number; pageSize: number; held: number; count: number }): number {
  const last = held < count ? Math.floor(held / pageSize) : Math.ceil(count / pageSize);
  return Math.min(asked, Math.max(1, last));
}

/** "Through Stripe", "Not through Stripe", or how much of each; null where nothing was paid. */
export function paidThroughText(row: Pick<FinanceRow, "paid_through">): string | null {
  const cents = (side: "stripe" | "not_stripe") =>
    (row.paid_through ?? []).reduce((sum, s) => (s.through === side ? sum + Math.round(s.amount_sgd * 100) : sum), 0);
  const stripe = cents("stripe");
  const own = cents("not_stripe");
  if (!stripe && !own) return null;
  if (!own) return "Through Stripe";
  if (!stripe) return "Not through Stripe";
  return `${signedSgd(stripe / 100)} through Stripe, ${signedSgd(own / 100)} not`;
}

const WHERE = { in_app: "In the app", outside: "Outside the app", both: "In the app and outside" } as const;
/** Where the customer paid: "In the app". Null where nothing was paid, or nobody said. The CSV says the same. */
export const paidWhere = (row: Pick<FinanceRow, "paid_where">): string | null => (row.paid_where ? WHERE[row.paid_where] : null);

/** What a row was paid with: "Visa ··4242", or "Not recorded" where money was taken and nobody wrote down how. */
export const paidWith = (row: Pick<FinanceRow, "method_label" | "paid_through">): string | null =>
  row.method_label ?? ((row.paid_through?.length ?? 0) > 0 ? "Not recorded" : null);

/** The two in one line: "PayNow, in the app". */
export function paidLine(row: Pick<FinanceRow, "method_label" | "paid_through" | "paid_where">): string | null {
  const where = paidWhere(row);
  return [paidWith(row), where && where[0]!.toLowerCase() + where.slice(1)].filter(Boolean).join(", ") || null;
}

/** What a row was for, under the name of who it is with. A Refund says what it gave back, when known. */
export function whatFor(row: FinanceRow): string | null {
  return [row.variant, row.refund_of].filter(Boolean).join(", ") || null;
}

/** The page of what a row is for: the session pay is for, or the workshop a ticket is. Null for the rest, which have none. */
export function itemHref(row: FinanceRow): string | null {
  if (row.pay_kind === "class" || row.pay_kind === "pt") return `/admin/schedule/${row.pay_kind}/${row.id}`;
  const workshop = row.pay_kind === "workshop" ? row.id : row.workshop_id;
  return workshop ? `/admin/schedule/workshop/${workshop}/edit` : null;
}

/** The customer's page. Null on pay, and for a customer since deleted. */
export const customerHref = (row: FinanceRow): string | null => (row.client_id ? `/admin/customers/${row.client_id}` : null);

/** The Staff page, open on whoever sold or taught it. Null for a self-purchase, and where nobody is named. */
export function staffHref(row: FinanceRow): string | null {
  const id = row.processed_by ? row.processed_by.staff_id : row.instructor_id;
  return id ? `/admin/staff?staff=${id}` : null;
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

/** What to say once extra pay or a deduction is saved, when it is not on the screen to be seen. */
export function manualEntryAdded(day: string, range: DateRange, today: string): string {
  const date = formatPlainDay(day, day.slice(0, 4) === today.slice(0, 4) ? "d MMMM" : "d MMMM yyyy");
  if (day > today) return `Saved. It is dated ahead, so it appears in Finance on ${date}.`;
  if (range && (day < range.from || day > range.to)) return `Saved under ${date}, outside the period shown.`;
  return "Added";
}
