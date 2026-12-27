// The portal's Finance surface: the routes the Finance screen calls and the
// shapes it reads. Mirrors be/src/routes/portal/admin/finance.ts.
//
// Every figure on the screen comes out of ONE request, because the backend
// computes rows and tiles from one filtered set (be/src/services/finance/
// totals.ts). Nothing here adds anything up — if a total is wrong, it is wrong
// in one place, and that place is the backend.
//
// The CSV is the same read with the same filters, so the file a bookkeeper opens
// and the table an admin was looking at cannot describe different periods.
//
// Error copy is NOT duplicated here: a pay edit fails the same four ways it
// always has, so `payrollErrorMessage`/`payrollNeedsReload` are imported from
// ./payroll rather than restated.
import type { Api } from "@/lib/api";
import { rangeToParams, type DateRange } from "@/lib/date-range";
import { atLocalTime } from "@/lib/local-day";
import { downloadFile } from "@/lib/download";
import { ALL_ENTITIES } from "@/lib/entities";

export {
  payrollErrorMessage as financeErrorMessage,
  payrollNeedsReload as financeNeedsReload,
} from "./payroll";

/** Mirrors `MoneyEventKind` in be/src/services/finance/events.ts. */
export type MoneyEventKind =
  | "purchase"
  | "addon"
  | "workshop_ticket"
  | "corporate"
  | "merch"
  | "refund"
  | "instructor_pay"
  | "manual";

/**
 * What the transaction was, in the studio's words. Mirrors `MoneyEventType` in
 * be/src/services/finance/events.ts — NOT the same axis as `kind`, which says
 * where the row came from and whether it can be edited.
 */
export type FinanceType =
  | "credit"
  | "unlimited"
  | "trial"
  | "pt_package"
  | "addon"
  | "workshop"
  | "corporate"
  | "merch"
  | "refund"
  | "class"
  | "pt_session"
  | "manual";

/**
 * Display names for the type column and the type filter — one source, so a
 * filter option can never read differently from the rows it selects.
 *
 * Insertion order IS the filter's order: what the studio sells first, then what
 * it pays for, then Refunds. The dropdown maps over this rather than keeping a
 * second list of the same twelve in a different order.
 */
export const FINANCE_TYPE_LABEL: Record<FinanceType, string> = {
  credit: "Credit",
  unlimited: "Unlimited",
  trial: "Trial",
  pt_package: "PT Package",
  addon: "Add-on",
  workshop: "Workshop",
  corporate: "Corporate",
  merch: "Merch",
  class: "Class",
  pt_session: "PT Session",
  manual: "Manual",
  refund: "Refund",
};

export const FINANCE_TYPES = Object.keys(FINANCE_TYPE_LABEL) as FinanceType[];

/**
 * How a row was paid, by category. Mirrors `METHOD_CATEGORIES` in
 * be/src/services/finance/methods.ts, which files the payment provider's own
 * method names under these. Insertion order is the filter's order.
 */
export type MethodCategory = "card" | "paynow" | "wallet" | "bank_transfer" | "cash" | "gift" | "other";

export const METHOD_CATEGORY_LABEL: Record<MethodCategory, string> = {
  card: "Card",
  paynow: "PayNow",
  wallet: "Wallet",
  bank_transfer: "Bank transfer",
  cash: "Cash",
  gift: "Gift",
  other: "Other",
};

export const METHOD_CATEGORIES = Object.keys(METHOD_CATEGORY_LABEL) as MethodCategory[];

/** One way a row was paid. Mirrors `FinanceMethod` in be/src/services/finance/totals.ts. */
export interface FinanceMethod {
  category: MethodCategory;
  method: string;
  card_brand: string | null;
  card_last4: string | null;
  wallet: string | null;
  label: string | null;
}

/** The Location filter value for rows that record no Location at all. */
export const UNATTRIBUTED = "unattributed";

/**
 * The Entity filter value for rows filed under no Entity: workshops, merch and
 * manual entries, and sales whose package names none. A value, not the absence
 * of a filter, like UNATTRIBUTED.
 */
export const NO_ENTITY = "none";

/** What a row says in the Entity column when it is filed under none. */
export const NO_ENTITY_LABEL = "No entity";

/**
 * The Entity filter's options: each live Entity, then "No entity" for the rows
 * filed under none (workshops, merch, manual entries). Shown only for a studio
 * with two or more Entities (`showEntityFilter`): with one the filter would
 * narrow nothing.
 */
export function entityFilterOptions(entities: readonly { id: string; name: string }[]): { val: string; label: string }[] {
  return [...entities.map((e) => ({ val: e.id, label: e.name })), { val: NO_ENTITY, label: NO_ENTITY_LABEL }];
}

/**
 * Who the figures are about when an Entity is chosen, for the tiles that say so:
 * null with no filter. An id that is no longer in the list (an archived Entity
 * opened from a link) still reads as an entity rather than as the whole studio.
 */
export function entityScopeName(value: string, entities: readonly { id: string; name: string }[]): string | null {
  if (value === ALL_ENTITIES) return null;
  if (value === NO_ENTITY) return NO_ENTITY_LABEL;
  return entities.find((e) => e.id === value)?.name ?? "this entity";
}

export interface FinanceRow {
  kind: MoneyEventKind;
  type: FinanceType;
  id: string;
  occurred_at: string;
  ends_at: string | null;
  /** Which one of the type — "Bundle of 10", the class's name. */
  variant: string | null;
  /** The member who paid, or the instructor being paid. */
  user_name: string | null;
  location_id: string | null;
  location_name: string | null;
  unattributed: boolean;
  /**
   * The Entity the row is filed under; null is "No entity". Optional because
   * the portal and the backend deploy apart, and an older backend sends
   * neither: absent reads as "No entity".
   */
  entity_id?: string | null;
  entity_name?: string | null;
  list_price_sgd: number | null;
  paid_sgd: number | null;
  discount_sgd: number | null;
  promo_code: string | null;
  refunded: boolean;
  /**
   * A **Complimentary Package** — given by an admin at no charge. It is
   * listed at S$0 against its list price and counts towards no total, so the
   * table says so rather than letting the two figures read as a discount.
   */
  complimentary: boolean;
  /**
   * Every way it was paid — two for a Part Payment paid two ways. Empty
   * on money out. Optional because the portal and the backend deploy apart, and
   * an older backend sends neither field: absent reads as "none".
   */
  methods?: FinanceMethod[];
  /**
   * The methods as the backend words them — "Visa ··4242", "Visa ··4242 +
   * PayNow" — so the table and the CSV say the same thing. Null when none.
   */
  method_label?: string | null;
  instructor_id: string | null;
  instructor_name: string | null;
  pay_sgd: number | null;
  /** A session whose pay has not been decided — not pay of zero. */
  unpriced: boolean;
  /** Which table a pay edit writes to. Null on every money-in row. */
  pay_kind: "class" | "pt" | "workshop" | "manual" | null;
  class_type_id: string | null;
  session_type: "1on1" | "2on1" | null;
  duration_minutes: number | null;
  /**
   * Whether this row's amount may be changed. Comes from the backend and is
   * NEVER re-derived here: a purchase or a Refund is the payment provider's
   * record, and a screen that decided for itself which rows were editable is
   * one bug away from letting an admin restate it.
   */
  editable: boolean;
}

export interface FinanceTotals {
  gross_sgd: number;
  discounts_sgd: number;
  refunds_sgd: number;
  instructor_pay_sgd: number;
  net_sgd: number;
}

export interface FinanceInstructorTotal {
  instructor_id: string;
  instructor_name: string;
  total_sgd: number;
  session_count: number;
}

export interface FinanceResponse {
  rows: FinanceRow[];
  /** Over the WHOLE filtered range — never the visible page. */
  totals: FinanceTotals;
  instructor_totals: FinanceInstructorTotal[];
  /** Sessions with no pay set. Counted, excluded from every total. */
  unpriced_count: number;
}

export interface FinanceFilters {
  /** One transaction type, or empty for every type. */
  type?: string;
  /** Free text over the member's or the instructor's name. */
  q?: string;
  /** A Location id, or UNATTRIBUTED. Empty means every Location. */
  location?: string;
  /** An Entity id, or NO_ENTITY. Empty means every Entity. Narrows the overview too. */
  entity?: string;
  needsPay?: boolean;
  /** One method category, or empty for any. Money out is never paid any way, so it drops out. */
  method?: string;
  range: DateRange;
}

/* --------------------------- Filter in the URL ---------------------------- */

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What the address bar carries of the screen: the Needs-pay filter and the
 * period, as `?needs_pay=1&from=&to=` (plain local days). A staff bell link
 * opens Finance already on them. A bare URL is today's screen: `fallback`
 * period, every row. An empty `from` and `to` is All time.
 */
export function parseFinanceSearch(
  search: string,
  fallback: DateRange,
): { needsPay: boolean; range: DateRange } {
  const p = new URLSearchParams(search);
  const needsPay = p.get("needs_pay") === "1";
  if (!p.has("from") && !p.has("to")) return { needsPay, range: fallback };
  const from = p.get("from") ?? "";
  const to = p.get("to") ?? "";
  if (from === "" && to === "") return { needsPay, range: null };
  if (DAY.test(from) && DAY.test(to)) return { needsPay, range: { from, to } };
  return { needsPay, range: fallback };
}

/** The query string for `parseFinanceSearch` to read back. */
export function financeSearch(state: { needsPay: boolean; range: DateRange }): string {
  const p = new URLSearchParams();
  if (state.needsPay) p.set("needs_pay", "1");
  p.set("from", state.range?.from ?? "");
  p.set("to", state.range?.to ?? "");
  return `?${p.toString()}`;
}

/** Empty strings mean "no filter" — that is what a picker's "All" option is. */
const toParams = (timezone: string, f: FinanceFilters) => ({
  type: f.type || undefined,
  q: f.q?.trim() || undefined,
  location: f.location || undefined,
  needs_pay: f.needsPay ? "true" : undefined,
  ...rangeToParams(timezone, f.range),
  ...(f.method ? { method: f.method } : {}),
  ...(f.entity ? { entity: f.entity } : {}),
});

/** `timezone` is the studio's: the period's days become its midnights. */
export function fetchFinance(api: Api, timezone: string, filters: FinanceFilters): Promise<FinanceResponse> {
  return api.get<FinanceResponse>("/portal/admin/finance", toParams(timezone, filters));
}

/* -------------------------------- Overview -------------------------------- */

export type SaleCategory = "classes" | "pt" | "workshops" | "corporate" | "merch";

export const SALE_CATEGORY_LABEL: Record<SaleCategory, string> = {
  classes: "Classes",
  pt: "Personal training",
  workshops: "Workshops",
  corporate: "Corporate",
  merch: "Merch",
};

export interface CategorySales {
  category: SaleCategory;
  /** Sums to the Gross tile across all categories. */
  gross_sgd: number;
  collected_sgd: number;
  count: number;
}

export interface ClassPopularity {
  class_type_id: string;
  name: string;
  /** Check-ins, not bookings. */
  attended: number;
  /** The same count over the equally-long window before. Null on All time. */
  previous: number | null;
}

export interface FinanceOverview {
  totals: FinanceTotals;
  /** Sessions with no pay set. Excluded from Net, so Net says so. */
  unpriced_count: number;
  /**
   * Money taken against purchases that have granted nothing yet — a
   * member part-way through paying with two cards.
   *
   * **Not revenue**, and never inside Gross or Net: a purchase enters the
   * figures once, when it closes. It is shown so that money the studio holds is
   * visible rather than missing. Like Active Members, it is a stock read now,
   * not a flow measured over the period.
   */
  held_on_open_purchases_sgd: number;
  sales_by_category: CategorySales[];
  by_instructor: FinanceInstructorTotal[];
  members: { active: number; joined: number };
  classes: ClassPopularity[];
}

/**
 * The overview reads a period and an Entity — it deliberately ignores the
 * ledger's type/user/location filters. A "total sales" figure narrowed to one
 * instructor is not an overview, and a reader who scrolled past the filters
 * would have no way to tell that the number above them had moved. The Entity is
 * the exception: it names the Entity the whole page is about, so the
 * summary follows it exactly as the table does.
 */
export function fetchFinanceOverview(
  api: Api,
  timezone: string,
  range: DateRange,
  entity?: string,
): Promise<FinanceOverview> {
  return api.get<FinanceOverview>("/portal/admin/finance/overview", {
    ...rangeToParams(timezone, range),
    ...(entity ? { entity } : {}),
  });
}

/**
 * Download the filtered rows as CSV: the same filters the ledger was read with.
 *
 * As the bytes the backend sent, not through `api.get`: reading them as text
 * drops the byte-order mark the file starts with, and without it Excel on
 * Windows garbles every "··" and "—" in it.
 */
export function downloadFinanceCsv(
  getToken: () => Promise<string | null>,
  timezone: string,
  filters: FinanceFilters,
): Promise<void> {
  const query = new URLSearchParams(
    Object.entries(toParams(timezone, filters)).filter((e): e is [string, string] => e[1] !== undefined),
  ).toString();
  // A null range is the "All time" preset — name the file for it rather than
  // for two undefineds.
  const span = filters.range ? `${filters.range.from}-to-${filters.range.to}` : "all-time";
  return downloadFile(getToken, `/portal/admin/finance/export${query ? `?${query}` : ""}`, {
    fallbackName: `finance-${span}.csv`,
    failure: "The transactions could not be exported.",
  });
}

/* --------------------------------- Writes -------------------------------- */

/**
 * `instructor_id` targets this row's specific instructor (main/supporting/
 * workshop) — required for workshops, and needed for classes and PT sessions
 * with supporting instructors so the write doesn't fall through to the
 * main-instructor back-compat path. Pass the row, not its id, so it can't be
 * left off.
 */
export function saveInstructorPay(
  api: Api,
  row: FinanceRow,
  paySgd: number | null,
): Promise<unknown> {
  if (!row.pay_kind) throw new Error(`row ${row.kind} carries no pay to edit`);
  return api.patch(`/portal/admin/finance/pay/${row.pay_kind}/${row.id}`, {
    instructor_pay_sgd: paySgd,
    instructor_id: row.instructor_id,
  });
}

/** `day` is a YYYY-MM-DD from a date input; the API wants the studio's midnight of it, as an instant. */
export function createManualEntry(
  api: Api,
  entry: { instructorId: string; amountSgd: number; label: string; day: string; timezone: string },
): Promise<unknown> {
  return api.post("/portal/admin/finance/manual", {
    instructor_id: entry.instructorId,
    amount_sgd: entry.amountSgd,
    label: entry.label,
    entry_date: atLocalTime(entry.timezone, entry.day, "00:00").toISOString(),
  });
}

/** Only Manual Entries can be deleted — the rest are records of work done. */
export function deleteManualEntry(api: Api, id: string): Promise<unknown> {
  return api.del(`/portal/admin/finance/manual/${id}`);
}
