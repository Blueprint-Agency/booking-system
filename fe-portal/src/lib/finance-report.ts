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
  type MethodCategory,
  type PaidThrough,
  type SaleCategory,
} from "./finance";
import type { DateRange } from "./date-range";

/** Each empty where it narrows nothing. */
export interface ReportFilter {
  /** A side of the money, or the sessions that need an amount. */
  show: string;
  /** `category:classes`, `type:credit`, or `pay:workshop`, whose Type a sold ticket shares. */
  type: string;
  /** `in_app`, `outside`, `outside:cash`; `stripe`, `not_stripe`, `not_recorded`, `not_stripe:cash`; or a method alone: `card`. */
  paid: string;
  /** CUSTOMER, a staff id or NOT_SET. */
  by: string;
  location: string;
  q: string;
}

export const NO_FILTER: ReportFilter = { show: "", type: "", paid: "", by: "", location: "", q: "" };

export const NEEDS_AMOUNT = "needs_amount";

/** What one choice of the first dropdown sets. */
type What = Pick<ReportFilter, "show" | "type">;
/** Show and Type as the dropdown's one value. */
export const whatOf = (f: What): string => [f.show, f.type].filter(Boolean).join("|");

const sold = Object.entries(SALE_CATEGORY_LABEL).map(([c, label]) => ({ value: whatOf({ show: "sales", type: `category:${c}` }), label, group: "Sales" }));
export const WHAT_OPTIONS: SelectMenuOption[] = [
  { value: "", label: "Everything" },
  { value: "sales", label: "All sales", group: "Sales" },
  ...sold,
  { value: "discounted", label: "Discounted", chosen: "Discounted sales", group: "Sales" },
  { value: "refunds", label: "Refunds" },
  { value: "pay", label: "All instructor pay", group: "Instructor pay" },
  { value: NEEDS_AMOUNT, label: "Needs an amount", group: "Instructor pay" },
];

/** The filter for a choice of `WHAT_OPTIONS`. */
export function narrowTo(value: string): What {
  const [show = "", type = ""] = value.split("|");
  return { show, type };
}

/*
 * The rest are no choices: a line of the summary opens them, or an address from
 * when they were. They hold as they always did, and `showing` names them.
 */
const SHOW_LABEL: Record<string, string> = {
  customers: "Sales and refunds",
  sales: "Sales only",
  discounted: "Discounted sales",
  refunds: "Refunds only",
  pay: "Instructor pay",
  [NEEDS_AMOUNT]: "Needs an amount",
};
const TYPE_LABEL: Record<string, string> = {
  ...Object.fromEntries(Object.entries(SALE_CATEGORY_LABEL).map(([c, label]) => [`category:${c}`, `${label}, free ones too`])),
  ...Object.fromEntries(Object.entries(FINANCE_TYPE_LABEL).map(([t, label]) => [`type:${t}`, label])),
  "type:manual": "Extra pay or deduction",
  "type:stripe_fee": "Stripe fees of payments given back",
  "pay:workshop": "Workshop pay",
};

const methods = Object.entries(METHOD_CATEGORY_LABEL) as [MethodCategory, string][];
/** What a payment can be: where, a colon, and the method where one is asked for. */
const PAID_LABEL: Record<string, string> = {
  stripe: "Stripe payment",
  not_stripe: "Non-Stripe payment",
  not_recorded: "Not recorded",
  ...Object.fromEntries(methods.flatMap(([m, label]) => [[`not_stripe:${m}`, `${label} (non-Stripe)`], [m, label]])),
};

/** The customer paid by themselves. */
const IN_APP = { group: "In the app" };
/** Staff typed it in, or it came from the old system. */
const OUTSIDE = { group: "Outside the app" };
const paidIn = (where: typeof IN_APP, key: string, of: MethodCategory[]): SelectMenuOption[] => [
  { value: key, label: "All", chosen: `All ${where.group[0]!.toLowerCase()}${where.group.slice(1)}`, ...where },
  ...of.map((m) => ({
    value: `${key}:${m}`,
    label: METHOD_CATEGORY_LABEL[m],
    chosen: `${METHOD_CATEGORY_LABEL[m]}, ${where.group[0]!.toLowerCase()}${where.group.slice(1)}`,
    ...where,
  })),
];
const PAID_OPTIONS: SelectMenuOption[] = [
  { value: "", label: "Any payment" },
  ...paidIn(IN_APP, "in_app", ["card", "paynow"]),
  ...paidIn(OUTSIDE, "outside", ["paynow", "cash", "bank_transfer", "card"]),
];
/** The payment choices. A card outside the app is none for a studio known never to have taken one, unless it is what is `chosen`. */
export const paidOptions = (cardOutside: boolean | undefined, chosen: string): SelectMenuOption[] =>
  PAID_OPTIONS.filter((o) => o.value !== "outside:card" || cardOutside !== false || chosen === o.value);

const offered = (options: readonly SelectMenuOption[], value: string) => options.some((o) => o.value === value);

/** What narrows the list and is no choice of its dropdown, in words for each; null where the dropdown says it. */
export function unlisted(f: ReportFilter): { what: string | null; paid: string | null } {
  return {
    what: offered(WHAT_OPTIONS, whatOf(f)) ? null : [TYPE_LABEL[f.type], SHOW_LABEL[f.show]].filter(Boolean).join(", "),
    paid: offered(PAID_OPTIONS, f.paid) ? null : (PAID_LABEL[f.paid] ?? null),
  };
}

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
export const narrowedBy = (f: ReportFilter) => [whatOf(f), f.paid, f.by, f.location, f.q.trim()].filter(Boolean).length;

/**
 * How many sessions need an amount, or null where nobody has said. The summary
 * counts them; a list of exactly those is as good. Not knowing is not none.
 */
export function unsetCount(summary: number | undefined, filter: ReportFilter, listed: number | undefined): number | null {
  if (summary !== undefined) return summary;
  return filter.show === NEEDS_AMOUNT && narrowedBy(filter) === 1 && listed !== undefined ? listed : null;
}

/** What the page was showing when it last settled which figures to read. */
export interface Showing {
  /** What the figures are of: the period and the Entity. Another is another object. */
  of: unknown;
  tab: FinanceTab;
  filter: ReportFilter;
  /** How many entries were added here. */
  added: number;
}

/**
 * Whether the period's figures are read for what is shown now: anew for another
 * period, and behind those on screen once for an entry added, whichever tab is
 * shown by then, and for each time Report reads its list for another filter or a
 * return to it. A sort or a page turn does not read them again.
 */
export function figuresRead(was: Showing | null, now: Showing): "anew" | "behind" | null {
  if (!was || was.of !== now.of) return "anew";
  if (was.added !== now.added) return "behind";
  if (now.tab !== "report") return null;
  return was.tab !== "report" || was.filter !== now.filter ? "behind" : null;
}

const THROUGH: readonly PaidThrough[] = ["in_app", "outside", "stripe", "not_stripe", "not_recorded"];

/** The filter as the backend takes it. */
export function toLedger(f: ReportFilter): Omit<FinanceFilters, "range"> {
  const [kind, what] = f.type.split(":") as [string, string | undefined];
  const [paid, own] = f.paid.split(":") as [string, string | undefined];
  const through = THROUGH.find((t) => t === paid) ?? "";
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
const KNOWN: Partial<Record<keyof ReportFilter, ReadonlySet<string>>> = {
  show: new Set(Object.keys(SHOW_LABEL)),
  type: new Set(Object.keys(TYPE_LABEL)),
  paid: new Set([...Object.keys(PAID_LABEL), ...PAID_OPTIONS.map((o) => o.value)]),
};
const ID = /^[0-9a-f-]{36}$/i;

/** The filter an address opens Report on. An older one named a tab for its pay, and the bell's asks for what needs an amount. What is no choice any more narrows nothing. */
export function parseReportFilter(search: string): ReportFilter {
  const p = new URLSearchParams(search);
  const filter = { ...NO_FILTER };
  for (const key of KEYS) {
    const value = p.get(PARAM[key]) ?? "";
    const known = KNOWN[key]
      ? KNOWN[key].has(value)
      : ID.test(value) || (key === "by" && [CUSTOMER, NOT_SET].includes(value));
    if (known) filter[key] = value;
  }
  if (p.get("needs_pay") === "1") filter.show = NEEDS_AMOUNT;
  else if (p.get("tab") === "pay" && !filter.show) filter.show = "pay";
  // Only sales and refunds are paid any way, so beside that it narrows nothing.
  if (filter.paid && filter.show === "customers") filter.show = "";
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
