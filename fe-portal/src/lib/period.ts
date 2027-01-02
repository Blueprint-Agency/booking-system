/**
 * What `PeriodControl` decides, apart from the page: which month a range is, the
 * month before and after it, and what it is called. Plain `YYYY-MM-DD` days, with
 * the studio's `today` handed in.
 */
import { presetRange, sameRange, type DateRange, type PresetKey } from "./date-range";
import { formatPlainDay } from "./formatters";
import { addMonths, endOfMonth, startOfMonth } from "./studio-time";

/** The periods offered by name, months first. A date range of any other kind is Custom dates. */
export const PERIODS: { key: PresetKey; label: string }[] = [
  { key: "month", label: "This month" },
  { key: "lastmonth", label: "Last month" },
  { key: "today", label: "Today" },
  { key: "week", label: "This week" },
  { key: "7d", label: "Last 7 days" },
  { key: "14d", label: "Last 14 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "year", label: "This year" },
  { key: "all", label: "All time" },
];

/** The named period a range is, if any. On the 2nd of January this month and this year are one range: the month. */
export const periodOf = (timezone: string, range: DateRange) =>
  PERIODS.find((p) => sameRange(presetRange(timezone, p.key), range));

/** The month starting on `first`, up to today while it is still running. */
function monthFrom(first: string, today: string): NonNullable<DateRange> {
  return { from: first, to: first === startOfMonth(today) ? today : endOfMonth(first) };
}

/** The first day of the month a range is, whole or so far; null when it is not one month. */
export function monthOf(range: DateRange, today: string): string | null {
  if (!range || range.from !== startOfMonth(range.from)) return null;
  return sameRange(range, monthFrom(range.from, today)) || range.to === endOfMonth(range.from) ? range.from : null;
}

/** The month before (-1) or after (1). Null when the range is no month, or the next one has not begun. */
export function stepMonth(range: DateRange, today: string, by: -1 | 1): DateRange {
  const month = monthOf(range, today);
  if (!month) return null;
  const to = addMonths(month, by);
  return to > startOfMonth(today) && by > 0 ? null : monthFrom(to, today);
}

/** What the control reads: the month's name, the named period, or Custom dates. */
export function periodName(timezone: string, range: DateRange, today: string): string {
  const month = monthOf(range, today);
  if (month) return formatPlainDay(month, "MMMM yyyy");
  return periodOf(timezone, range)?.label ?? "Custom dates";
}

/**
 * What the control's button says. A month is its own dates. Any other period has
 * them beside its name, and dates of the reader's own are their name.
 */
export function periodLabel(timezone: string, range: DateRange, today: string): { name: string; dates: string | null } {
  const name = periodName(timezone, range, today);
  const dates = spanOf(range, "");
  if (!dates || monthOf(range, today)) return { name, dates: null };
  return periodOf(timezone, range) ? { name, dates } : { name: dates, dates: null };
}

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
