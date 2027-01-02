/**
 * The Workshops & retreats page: what `GET /portal/admin/workshops/price-list`
 * sends, the page's place in the address bar, and how a workshop's dates, prices
 * and places read. The backend works every price out; nothing here does.
 */
import { formatDate, formatSgd, formatTime } from "./formatters";

export const WORKSHOP_VIEWS = [
  { value: "upcoming", label: "Upcoming", empty: "No upcoming workshops." },
  { value: "past", label: "Past", empty: "No past workshops." },
  { value: "cancelled", label: "Cancelled", empty: "No cancelled workshops." },
] as const;
export type WorkshopView = (typeof WORKSHOP_VIEWS)[number]["value"];

export interface PricedTier {
  id: string;
  name: string;
  regular_price_sgd: string;
  /** What checkout charges now. */
  price_sgd: string;
  /** What lowered it below the regular price, and when that ends. */
  reduction: { by: "early_bird" | "promotion"; until: string } | null;
  /** Null when the tier covers no day. */
  places_left: number | null;
  /** The days it covers, which may be fewer than the workshop's. */
  starts_at: string | null;
  ends_at: string | null;
  days_count: number;
}

export interface PricedWorkshop {
  id: string;
  name: string;
  location_name: string;
  starts_at: string | null;
  ends_at: string | null;
  days_count: number;
  /** Whether the customer asked about (`client_id`) already holds a place in it. */
  already_booked: boolean;
  tiers: PricedTier[];
}

export interface WorkshopPrices {
  workshops: PricedWorkshop[];
  counts: Record<WorkshopView, number>;
  total: number;
  page: number;
  page_size: number;
}

/**
 * Every workshop staff can sell this customer a place on: the upcoming ones,
 * then the ended ones, to record who came. Each list's pages are joined.
 */
export async function fetchWorkshopsToSell(
  api: { get: <T>(path: string, query?: Record<string, string | number>) => Promise<T> },
  clientId: string,
): Promise<PricedWorkshop[]> {
  const all: PricedWorkshop[] = [];
  for (const view of ["upcoming", "past"] as const) {
    let read = 0;
    for (let page = 1; ; page++) {
      const { workshops, total } = await api.get<WorkshopPrices>("/portal/admin/workshops/price-list", {
        view,
        client_id: clientId,
        page,
        page_size: 100,
      });
      all.push(...workshops);
      read += workshops.length;
      if (workshops.length === 0 || read >= total) break;
    }
  }
  return all;
}

export interface WorkshopListState {
  view: WorkshopView;
  page: number;
  pageSize: number;
}

const PAGE_SIZES = [25, 50, 75, 100];
const DEFAULT_PAGE_SIZE = 25;
const LIST_PATH = "/admin/workshops";

export function readWorkshopList(search: string): WorkshopListState {
  const p = new URLSearchParams(search);
  const page = Number(p.get("page"));
  const size = Number(p.get("size"));
  return {
    view: WORKSHOP_VIEWS.find((v) => v.value === p.get("view"))?.value ?? "upcoming",
    page: Number.isInteger(page) && page > 0 ? page : 1,
    pageSize: PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE,
  };
}

/** The list's place as a query string, and nothing for what it opens on. */
function workshopListSearch(s: WorkshopListState): string {
  const p = new URLSearchParams();
  if (s.view !== "upcoming") p.set("view", s.view);
  if (s.page > 1) p.set("page", String(s.page));
  if (s.pageSize !== DEFAULT_PAGE_SIZE) p.set("size", String(s.pageSize));
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}

export const workshopListHref = (s: WorkshopListState) => `${LIST_PATH}${workshopListSearch(s)}`;
export const newWorkshopHref = (s: WorkshopListState) => `${LIST_PATH}/new${workshopListSearch(s)}`;
/** The editor, which carries the list's place so that leaving it returns there. */
export const editWorkshopHref = (id: string, s: WorkshopListState) => `${LIST_PATH}/${id}/edit${workshopListSearch(s)}`;

/** The link back from the editor, off the query it was opened with. */
export const workshopListBack = (search: string) => ({
  href: workshopListHref(readWorkshopList(search)),
  label: "Workshops & retreats",
});

type Dated = Pick<PricedWorkshop, "starts_at" | "ends_at" | "days_count">;

/** Its day and its times, or its first and last day and how many it has. */
export function workshopWhen(timezone: string, w: Dated): { days: string; detail: string | null } {
  if (!w.starts_at || !w.ends_at) return { days: "No dates yet", detail: null };
  if (w.days_count === 1) {
    return {
      days: formatDate(timezone, w.starts_at, "EEE d MMM yyyy"),
      detail: `${formatTime(timezone, w.starts_at)} – ${formatTime(timezone, w.ends_at)}`,
    };
  }
  const sameYear = formatDate(timezone, w.starts_at, "yyyy") === formatDate(timezone, w.ends_at, "yyyy");
  const from = formatDate(timezone, w.starts_at, sameYear ? "d MMM" : "d MMM yyyy");
  return { days: `${from} – ${formatDate(timezone, w.ends_at, "d MMM yyyy")}`, detail: `${w.days_count} days` };
}

/** The same on one line: "Sat 9 Jan 2027, 9:00am – 5:00pm", or "9 Jan – 11 Jan 2027 · 3 days". */
export function workshopDates(timezone: string, w: Dated): string {
  const { days, detail } = workshopWhen(timezone, w);
  return detail ? `${days}${w.days_count === 1 ? ", " : " · "}${detail}` : days;
}

export const tierPrice = (sgd: string) => (Number(sgd) === 0 ? "Free" : formatSgd(Number(sgd)));

/** An early bird ends at a time of day; a Promotion runs to the end of its last day. The year only when it isn't this one. */
export function reductionText(
  timezone: string,
  r: NonNullable<PricedTier["reduction"]>,
  now: string = new Date().toISOString(),
): string {
  const thisYear = formatDate(timezone, r.until, "yyyy") === formatDate(timezone, now, "yyyy");
  const day = formatDate(timezone, r.until, thisYear ? "d MMM" : "d MMM yyyy");
  return r.by === "early_bird" ? `Early bird until ${day}, ${formatTime(timezone, r.until)}` : `Promotion until ${day}`;
}

export function placesText(left: number): string {
  if (left === 0) return "Full";
  return `${left} ${left === 1 ? "place" : "places"} left`;
}
