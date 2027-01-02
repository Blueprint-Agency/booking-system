/**
 * What each page reads as it opens, for `early-reads.ts` to send ahead of it.
 *
 * Keep it in step with the pages. The journey `e2e/journeys/early-reads.spec.ts`
 * opens every one of them and fails on a read nobody used or one asked twice;
 * `next dev` names an unused one in the console, on a page's first load only. What
 * a page reads and is not listed here goes unnoticed by both: it is only later. Only what a page reads straight away, and
 * always, belongs here. What it reads after another answer, on a tab or in a
 * dialog does not, nor anything when the address asks for something else (a
 * search, a filter, another day): then the page asks for itself.
 *
 * Finance is not here: its reads follow the period in its address.
 */
import { catalogHolds } from "./catalog";
import { presetRange, rangeToParams } from "./date-range";
import { sendEarlyReads, type EarlyUrl } from "./early-reads";
import { localDay } from "./local-day";
import { gridWindow, type ScheduleView } from "./schedule-grid";
import { parseStoredPosition, positionFromSearch, type SchedulePosition } from "./schedule-position";

/** Who is signed in: the session and the staff member (`portal-auth.ts`, `workspace-context.tsx`). */
const SESSION = "/auth/staff/get-session";
const ME = "/portal/auth/me";

const ADMIN = "/portal/admin";
const OWN = "/portal/instructor";
const ID = "([^/]+)";
const WORKSHOP = [
  `${ADMIN}/workshops/$1`,
  `${ADMIN}/workshops/$1/attendees`,
  `${ADMIN}/locations`,
  `${ADMIN}/instructors`,
  `${ADMIN}/rooms`,
];

/** The pages that open the same whatever the address adds. `$1` is the address's own id. */
const PAGES: [address: string, reads: string[]][] = [
  ["/admin/pt-requests", [`${ADMIN}/pt-sessions?status=all&location_id={location}`]],
  ["/admin/classpass", [`${ADMIN}/classpass`, `${ADMIN}/classpass/review?location_id={location}`]],
  ["/admin/rooms", [`${ADMIN}/rooms?include_archived=true&location_id={location}`]],
  [`/admin/customers/${ID}`, [`${ADMIN}/clients/$1`]],
  ["/admin/corporate-requests", [`${ADMIN}/corporate-requests?status=pending`]],
  ["/admin/paynow", [`${ADMIN}/paynow/payments`]],
  ["/admin/purchases", [`${ADMIN}/purchases`]],
  ["/admin/classes", [`${ADMIN}/class-packages`, `${ADMIN}/entities`]],
  ["/admin/private-sessions", [`${ADMIN}/pt-packages`, `${ADMIN}/policy`, `${ADMIN}/entities`]],
  ["/admin/packages/corporate", [`${ADMIN}/corporate-packages`, `${ADMIN}/entities`]],
  ["/admin/packages/corporate/new", [`${ADMIN}/entities`]],
  ["/admin/packages/promo-codes", [`${ADMIN}/promo-codes`]],
  ["/admin/packages/promo-codes/new", [`${ADMIN}/promo-codes/products`]],
  ["/admin/merch", [`${ADMIN}/merch?include_archived=true`]],
  ["/admin/staff", [`${ADMIN}/staff?include_archived=true`]],
  ["/admin/leave", [`${ADMIN}/leave?status=all`]],
  ["/admin/my-leave", ["/portal/leave"]],
  ["/admin/class-types", [`${ADMIN}/class-types?include_archived=true`, `${ADMIN}/entities`]],
  ["/admin/entities", [`${ADMIN}/entities`]],
  ["/admin/policy", [`${ADMIN}/policy`, `${ADMIN}/staff`, `${ADMIN}/feature-flags`]],
  ["/admin/business-details", [`${ADMIN}/settings/business-details`, `${ADMIN}/settings/logo`]],
  ["/admin/paynow-settings", [`${ADMIN}/paynow/settings`]],
  ["/admin/locations", [`${ADMIN}/locations?include_archived=true`]],
  [
    `/admin/schedule/class/${ID}`,
    [`${ADMIN}/schedule/classes/$1`, `${ADMIN}/instructors`, `${ADMIN}/class-types`, `${ADMIN}/rooms`],
  ],
  [`/admin/schedule/pt/${ID}`, [`${ADMIN}/schedule/pt/$1`, `${ADMIN}/instructors`, `${ADMIN}/rooms`]],
  [
    "/admin/schedule/new/class",
    [`${ADMIN}/class-types`, `${ADMIN}/instructors`, `${ADMIN}/rooms`, `${ADMIN}/class-packages`, `${ADMIN}/feature-flags`],
  ],
  ["/admin/schedule/new/workshop", [`${ADMIN}/locations`, `${ADMIN}/instructors`, `${ADMIN}/rooms`]],
  [`/admin/schedule/workshop/${ID}/edit`, WORKSHOP],
  [`/admin/workshops/${ID}/edit`, WORKSHOP],
  ["/instructor/pt-requests", [`${OWN}/pt-requests`]],
  ["/instructor/leave", ["/portal/leave"]],
  ["/instructor/profile", [`${OWN}/profile`]],
  [
    "/instructor/schedule/new/class",
    [`${OWN}/catalog/class-types`, `${OWN}/catalog/rooms`, `${OWN}/catalog/class-packages`, `${OWN}/catalog/features`],
  ],
];
const BY_ADDRESS = PAGES.map(([address, reads]) => [new RegExp(`^${address}$`), reads] as const);

/** A list whose search, filters and page are in its address: read ahead at its start only. */
const LISTS: Record<string, string> = {
  "/admin/customers": `${ADMIN}/clients?sort=joined&page=1&page_size=25&include_deleted=true`,
  "/admin/receipts": `${ADMIN}/receipts?page=1&page_size=25`,
  "/admin/workshops": `${ADMIN}/workshops/price-list?view=upcoming&page=1&page_size=25`,
  // The day's desk is the day the address names.
  "/admin/check-in": `${ADMIN}/check-in?location_id={several}`,
  "/instructor/check-in": `${OWN}/check-in`,
};

const TIMETABLES: Record<string, { storedUnder: string; beside: string; read: (window: string) => string }> = {
  "/admin/schedule": {
    storedUnder: "admin-schedule-position",
    beside: `${ADMIN}/entities`,
    read: (window) => `${ADMIN}/schedule?${window}&location_id={location}`,
  },
  "/instructor/schedule": {
    storedUnder: "instructor-schedule-position",
    beside: `${OWN}/catalog/entities`,
    read: (window) => `${OWN}/schedule?${window}`,
  },
};

const PAYROLL = "/instructor/payroll";

/** Every address with reads here, for the journey that opens each of them (`e2e/journeys/early-reads.spec.ts`). */
export const ADDRESSES: string[] = [
  ...Object.keys(TIMETABLES),
  ...Object.keys(LISTS),
  PAYROLL,
  ...PAGES.map(([address]) => address.replace(ID, ":id")),
];

const query = (from: string | undefined, to: string | undefined) =>
  new URLSearchParams({ ...(from && { from }), ...(to && { to }) }).toString();

/** What every page behind `WorkspaceProvider` reads; only the session anywhere else. */
export function shellReads(path: string): string[] {
  return /^\/(admin|instructor)(\/|$)/.test(path) ? [ME, SESSION] : [SESSION];
}

/**
 * What the page at `address` (a path and its query) reads as it opens. `timezone`
 * is the studio's; without one, a page that reads by the day is left out.
 * `stored` is the position this tab keeps for a timetable, where that is known.
 */
export function pageReads(
  address: string,
  timezone: string | null,
  stored: (key: string) => SchedulePosition | null = () => null,
): EarlyUrl[] {
  const at = address.indexOf("?");
  const path = at < 0 ? address : address.slice(0, at);
  const search = at < 0 ? "" : address.slice(at);
  const params = new URLSearchParams(search);
  // The bell's link to another location: the page reads once it has switched.
  if (params.has("location")) return [];

  const timetable = TIMETABLES[path];
  if (timetable) {
    if (!timezone) return [];
    const named = positionFromSearch(search);
    const bare = !named.date && !named.view;
    // Where it opens: `openingPosition`, with the day or week of a screen left to the script.
    const opens = (bare && stored(timetable.storedUnder)) || named;
    const window = (fallback: ScheduleView) => {
      const { from, to } = gridWindow(timezone, opens.view ?? fallback, opens.date ?? localDay(timezone));
      return timetable.read(query(from, to));
    };
    const entries: EarlyUrl = opens.view
      ? window(opens.view)
      : [bare ? timetable.storedUnder : "", window("day"), window("week")];
    return [entries, timetable.beside, ...(path === "/admin/schedule" ? [`${ADMIN}/instructors`] : [])];
  }

  if (LISTS[path]) return search ? [] : [LISTS[path]];

  if (path === PAYROLL && timezone) {
    const { from, to } = rangeToParams(timezone, presetRange(timezone, "month"));
    return [`${OWN}/payroll?${query(from, to)}`];
  }

  for (const [pattern, reads] of BY_ADDRESS) {
    const match = pattern.exec(path);
    // What the catalog read a moment ago it does not read again.
    if (match) return reads.map((read) => read.replace("$1", () => match[1] ?? "")).filter((read) => !catalogHolds(read));
  }
  return [];
}

function storedPosition(key: string): SchedulePosition | null {
  try {
    return parseStoredPosition(window.sessionStorage.getItem(key));
  } catch {
    return null;
  }
}

/** A link to `href` was just followed: ask for what its page reads while its code is on the way. */
export function readPageAhead(href: string, timezone: string | null): void {
  const to = new URL(href, window.location.href);
  if (to.origin !== window.location.origin || to.pathname === window.location.pathname) return;
  sendEarlyReads(pageReads(to.pathname + to.search, timezone, storedPosition), to.pathname);
}
