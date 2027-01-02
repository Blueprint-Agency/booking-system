/**
 * What narrows Finance's Report: the choices of its filters, what each asks the
 * backend for, and how they are written in the address, so a line of the summary
 * can open the rows it adds up and a reload keeps them.
 */
import { CUSTOMER, NOT_SET, processorFilterOptions, type Processor } from "./processed-by";
import { namedOptions, type SelectMenuOption } from "./select-menu";
import {
  FINANCE_TYPE_LABEL,
  METHOD_CATEGORY_LABEL,
  SALE_CATEGORY_LABEL,
  type FinanceFilters,
  type FinanceTab,
  type FinanceType,
  type MethodCategory,
  type SaleCategory,
} from "./finance";
import type { DateRange } from "./date-range";

/** Each empty where it narrows nothing. */
export interface ReportFilter {
  /** A side of the money, or the sessions that need an amount. */
  show: string;
  /** `category:classes`, `type:credit`, or `pay:workshop`, whose Type a sold ticket shares. */
  type: string;
  /** `stripe`, `not_stripe`, `not_recorded`, `not_stripe:cash`, or a method alone: `card`. */
  paid: string;
  /** CUSTOMER, a staff id or NOT_SET. */
  by: string;
  location: string;
  q: string;
}

export const NO_FILTER: ReportFilter = { show: "", type: "", paid: "", by: "", location: "", q: "" };

export const NEEDS_AMOUNT = "needs_amount";

export const SHOW_OPTIONS: SelectMenuOption[] = [
  { value: "", label: "Everything" },
  { value: "customers", label: "Sales and refunds" },
  { value: "sales", label: "Sales only" },
  { value: "discounted", label: "Discounted sales" },
  { value: "refunds", label: "Refunds only" },
  { value: "pay", label: "Instructor pay" },
  { value: NEEDS_AMOUNT, label: "Needs an amount" },
];

const types = (group: string, of: FinanceType[]): SelectMenuOption[] =>
  of.map((t) => ({ value: `type:${t}`, label: FINANCE_TYPE_LABEL[t], group }));

export const TYPE_OPTIONS: SelectMenuOption[] = [
  { value: "", label: "All types" },
  ...Object.entries(SALE_CATEGORY_LABEL).map(([c, label]) => ({ value: `category:${c}`, label, group: "Sold" })),
  ...types("Classes, in detail", ["credit", "unlimited", "trial", "addon"]),
  ...types("Instructor pay", ["class", "pt_session"]),
  { value: "pay:workshop", label: "Workshop pay", group: "Instructor pay" },
  { value: "type:manual", label: "Extra pay or deduction", group: "Instructor pay" },
  ...types("Other", ["stripe_fee"]),
];

const methods = Object.entries(METHOD_CATEGORY_LABEL) as [MethodCategory, string][];
/** What the studio takes itself. A gift is no payment, and a wallet only ever comes through Stripe. */
const OWN: MethodCategory[] = ["paynow", "card", "bank_transfer", "cash", "other"];

export const PAID_OPTIONS: SelectMenuOption[] = [
  { value: "", label: "Any payment" },
  { value: "stripe", label: "Through Stripe", group: "Stripe or not" },
  { value: "not_stripe", label: "Not through Stripe", group: "Stripe or not" },
  ...OWN.map((m) => ({ value: `not_stripe:${m}`, label: `${METHOD_CATEGORY_LABEL[m]}, not Stripe`, group: "Stripe or not" })),
  { value: "not_recorded", label: "Not recorded", group: "Stripe or not" },
  ...methods.map(([m, label]) => ({ value: m, label, group: "Paid with" })),
];

/** The Staff choices; `chosen` is among them even where the list of staff would leave them out. */
export function staffOptions(staff: readonly Processor[], chosen: string, nameOf: (id: string) => string | undefined): SelectMenuOption[] {
  const options = [{ value: "", label: "Any staff" }, ...processorFilterOptions(staff)];
  if (!chosen || options.some((o) => o.value === chosen)) return options;
  return [...options, { value: chosen, label: staff.find((s) => s.id === chosen)?.name ?? nameOf(chosen) ?? "This person", group: "Staff" }];
}

/** The Location choices. Most purchases record no Location: those count under any, and there is no choice of them alone. */
export const locationOptions = (locations: readonly { id: string; name: string }[]): SelectMenuOption[] => [
  { value: "", label: "Any location" },
  ...namedOptions(locations),
];

/** How many filters are on, what is searched for among them. */
export const narrowedBy = (f: ReportFilter) => [f.show, f.type, f.paid, f.by, f.location, f.q.trim()].filter(Boolean).length;

/**
 * How many sessions need an amount, or null where nobody has said. The summary
 * counts them; a list of exactly those is as good. Not knowing is not none.
 */
export function unsetCount(summary: number | undefined, filter: ReportFilter, listed: number | undefined): number | null {
  if (summary !== undefined) return summary;
  return filter.show === NEEDS_AMOUNT && narrowedBy(filter) === 1 && listed !== undefined ? listed : null;
}

/** The filter as the backend takes it. */
export function toLedger(f: ReportFilter): Omit<FinanceFilters, "range"> {
  const [kind, what] = f.type.split(":") as [string, string | undefined];
  const [paid, own] = f.paid.split(":") as [string, string | undefined];
  const through = paid === "stripe" || paid === "not_stripe" || paid === "not_recorded" ? paid : "";
  const needsPay = f.show === NEEDS_AMOUNT;
  return {
    side: needsPay ? "" : kind === "pay" && !f.show ? "pay" : (f.show as FinanceFilters["side"]),
    needsPay,
    ...(kind === "category" ? { category: what as SaleCategory } : { type: what ?? "" }),
    through,
    method: through ? (own ?? "") : paid,
    processedBy: f.by,
    location: f.location,
    q: f.q,
  };
}

/* ------------------------------- The address ------------------------------ */

/** Each filter's name in the address. What is searched for is a customer's name, and stays out of it. */
const PARAM = { show: "show", type: "type", paid: "paid", by: "by", location: "location" } as const;
const KEYS = Object.keys(PARAM) as (keyof typeof PARAM)[];
const KNOWN: Partial<Record<keyof ReportFilter, readonly SelectMenuOption[]>> = { show: SHOW_OPTIONS, type: TYPE_OPTIONS, paid: PAID_OPTIONS };
const ID = /^[0-9a-f-]{36}$/i;

/** The filter an address opens Report on. An older one named a tab for its pay, and the bell's asks for what needs an amount. What is no choice any more narrows nothing. */
export function parseReportFilter(search: string): ReportFilter {
  const p = new URLSearchParams(search);
  const filter = { ...NO_FILTER };
  for (const key of KEYS) {
    const value = p.get(PARAM[key]) ?? "";
    const known = KNOWN[key]
      ? KNOWN[key].some((o) => o.value === value)
      : ID.test(value) || (key === "by" && [CUSTOMER, NOT_SET].includes(value));
    if (known) filter[key] = value;
  }
  if (p.get("needs_pay") === "1") filter.show = NEEDS_AMOUNT;
  else if (p.get("tab") === "pay" && !filter.show) filter.show = "pay";
  return filter;
}

/** The query string `parseFinanceTab`, `parseFinancePeriod` and `parseReportFilter` read back. */
export function financeSearch({ tab, range, filter }: { tab: FinanceTab; range: DateRange; filter: ReportFilter }): string {
  const p = new URLSearchParams();
  if (tab === "report") {
    p.set("tab", tab);
    for (const key of KEYS) {
      if (key === "show" && filter.show === NEEDS_AMOUNT) p.set("needs_pay", "1");
      else if (filter[key]) p.set(PARAM[key], filter[key]);
    }
  }
  p.set("from", range?.from ?? "");
  p.set("to", range?.to ?? "");
  return `?${p.toString()}`;
}
