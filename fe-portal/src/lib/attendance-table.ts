/**
 * The attendance table: one row per member on a class or private session, each
 * with an editable Status. Shared by the Attendance page and the class page.
 *
 * What a booking's Status is, and what it may be changed to now, is the
 * backend's to decide (`be/src/services/bookings/status.ts`): a row arrives with
 * its choices. This file words them, sorts and searches the rows, and sends the
 * change.
 *
 * Pure but for the two calls. See attendance-table.test.ts.
 */
import { permissionRefusal } from "./access-refusal";
import { ApiError, type Api } from "./api";
import type { StaffCancellation } from "./cancellations";
import type { BookingSeat, BookingSource, StaffRole } from "./class-seats";
import { formatDate, formatTime } from "./formatters";
import { localDay } from "./local-day";
import type { RosterContact, RosterPackage } from "./roster-package";
import type { SelectMenuOption } from "./select-menu";

export type BookingStatus = "booked" | "attended" | "no_show" | "late_cancel" | "cancelled";
export type ChangeMethod = "qr" | "code" | "manual" | "client_app" | "system";

/** Something a booking may be changed to now, and what that does. */
export interface StatusChoice {
  to: BookingStatus;
  /** What becomes of what the booking spent; `none` when it spent nothing. */
  credit: "kept" | "returned" | "none";
  credits: number;
  frees_place: boolean;
  /** The credit goes back to a package already over, where it can't be used. */
  package_ended: boolean;
  /** Asked about before it is saved. */
  confirm: boolean;
}

/** A change staff would look for that can't be made now, and why. */
export interface BlockedChoice {
  to: BookingStatus;
  reason: "attendance_not_open" | "no_package" | "package_refunded" | "package_ended";
  /** When attendance opens, or when the package ended. */
  at: string | null;
}

/** One change of a booking's Status. Each part is null where nothing recorded it. */
export interface StatusChange {
  /** Null on the line that made the booking. */
  from: BookingStatus | null;
  to: BookingStatus;
  method: ChangeMethod | null;
  by: "client" | "staff" | "system" | null;
  staff_name: string | null;
  at: string | null;
}

export interface AttendanceRow {
  booking_id: string;
  client_id: string;
  name: string;
  /** Classes and private sessions ever attended here. */
  visits: number;
  /** An Admin's read only. */
  contact?: RosterContact;
  code: string;
  source: BookingSource;
  package: RosterPackage | null;
  /** On a 2-on-1, the member whose package paid for this seat too. */
  covered_by: string | null;
  status: BookingStatus;
  choices: StatusChoice[];
  blocked: BlockedChoice[];
  /** How it came to its status; null while it is only booked. */
  change: StatusChange | null;
  attended_at: string | null;
  /** Set on a cancelled booking. */
  cancellation: StaffCancellation | null;
}

export interface AttendanceTable {
  /** They add up to `rows`. */
  totals: { booked: number; attended: number; no_show: number; late_cancel: number };
  /** One per member. */
  rows: AttendanceRow[];
  /** Listed under the table, newest first. */
  cancelled: AttendanceRow[];
}

export interface BookingHistory {
  booking_id: string;
  code: string;
  /** Null on a private session. */
  seat: BookingSeat | null;
  promoted_from_waitlist: boolean;
  /** Newest first. */
  changes: StatusChange[];
}

/** What a missing value reads as. */
export const NONE = "–";

/* ── Status ────────────────────────────────────────────────────────── */

export const STATUS_LABEL: Record<BookingStatus, string> = {
  booked: "Booked",
  attended: "Attended",
  no_show: "No-show",
  late_cancel: "Late cancel",
  cancelled: "Cancelled",
};

/** The word's colour. Nothing else marks a status: no icon, no tint. */
export const STATUS_TONE: Record<BookingStatus, string> = {
  booked: "text-ink",
  attended: "text-sage",
  no_show: "text-error",
  late_cancel: "text-warning-ink",
  cancelled: "text-muted",
};

/** A class spends credits, a private session spends sessions. */
export type Unit = "credit" | "session";

const counted = (n: number, unit: Unit) => (n === 1 ? unit : `${unit}s`);
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What a choice does with the credit, under its name in the menu. The question that follows says the rest. */
export function choiceDetail(c: StatusChoice, unit: Unit): string | undefined {
  // Coming is what the credit was spent on, and an undo moves nothing: nothing is said.
  if (c.to === "attended" || c.to === "booked") return undefined;
  if (c.credit === "none") return `No ${unit} spent`;
  const credit = c.credits === 1 ? upper(unit) : `${c.credits} ${counted(c.credits, unit)}`;
  if (c.credit === "kept") return `${credit} used`;
  return `${credit} returned${c.package_ended ? ", but the package has ended" : ""}`;
}

/** The order the menu lists them in, whatever is offered. */
const STATUS_ORDER: readonly BookingStatus[] = ["booked", "attended", "no_show", "late_cancel", "cancelled"];

/** The Status menu: what may be chosen now, and what may not yet with the reason. */
export function statusMenuOptions(
  row: Pick<AttendanceRow, "choices" | "blocked">,
  unit: Unit,
  timezone: string,
  now?: Date,
): SelectMenuOption[] {
  return [
    ...row.choices.map((c) => ({ value: c.to, label: STATUS_LABEL[c.to], detail: choiceDetail(c, unit) })),
    ...row.blocked.map((b) => ({ value: b.to, label: STATUS_LABEL[b.to], detail: blockedDetail(b, timezone, now), disabled: true })),
  ].sort((a, b) => STATUS_ORDER.indexOf(a.value) - STATUS_ORDER.indexOf(b.value));
}

/** Why a change can't be made now, under its name in the menu. */
export function blockedDetail(b: BlockedChoice, timezone: string, now: Date = new Date()): string {
  switch (b.reason) {
    case "attendance_not_open": {
      if (!b.at) return "Attendance is not open yet";
      const time = formatTime(timezone, b.at);
      const today = localDay(timezone, b.at) === localDay(timezone, now);
      return `Opens ${today ? "at " : `${formatDate(timezone, b.at, "d MMM")}, `}${time}`;
    }
    case "no_package":
      return "Can't return the credit: no package is recorded";
    case "package_refunded":
      return "Can't return the credit: the package was refunded";
    case "package_ended":
      return `Can't return the credit: the package ended${b.at ? ` ${formatDate(timezone, b.at, "d MMM yyyy")}` : ""}. Extend it first.`;
  }
}

export interface ConfirmCopy {
  title: string;
  body: string;
  keep: string;
  confirm: string;
}

/** What a change does, said before it is saved. */
export function confirmCopy(row: Pick<AttendanceRow, "name" | "status" | "package">, c: StatusChoice, unit: Unit): ConfirmCopy {
  const credits = counted(c.credits, unit);
  const pkg = row.package?.name ?? "their package";
  const undone =
    row.status === "attended"
      ? "Their attended mark is taken back. "
      : row.status === "no_show"
        ? "The no-show is taken back. "
        : "";
  const back =
    c.credit === "returned"
      ? `${c.credits} ${credits} ${c.credits === 1 ? "goes" : "go"} back to ${pkg}${c.package_ended ? ", which has ended, so it can't be used unless you extend it" : ""}.`
      : `No ${unit} was spent, so there is nothing to return.`;
  if (c.to === "no_show") {
    return {
      title: `Mark ${row.name} as a no-show?`,
      body: `They booked and didn't come. ${row.status === "attended" ? undone : ""}${
        c.credit === "none" ? `No ${unit} was spent.` : `The ${credits} ${c.credits === 1 ? "stays" : "stay"} used.`
      } It doesn't count toward their cancellation limit, and you can undo it.`,
      keep: "Not now",
      confirm: "Mark as no-show",
    };
  }
  if (c.to === "late_cancel") {
    return {
      title: `Mark ${row.name} as a late cancel?`,
      body: `${undone}Their place is freed. ${
        c.credit === "none" ? `No ${unit} was spent.` : `The ${credits} from ${pkg} ${c.credits === 1 ? "stays" : "stay"} used.`
      } To book them again, use Add member.`,
      keep: "Not now",
      confirm: "Mark as late cancel",
    };
  }
  if (row.status === "late_cancel") {
    return {
      title: c.credit === "returned" ? `Return ${row.name}'s ${credits}?` : `Change ${row.name} to Cancelled?`,
      body: `${back} The booking becomes Cancelled instead of Late cancel. Their place isn't taken again.`,
      keep: "Not now",
      confirm: c.credit === "returned" ? `Return ${credits}` : "Change to Cancelled",
    };
  }
  return {
    title: `Cancel ${row.name}'s booking?`,
    body: `${undone}Their place is freed. ${back} To book them again, use Add member.`,
    keep: "Keep booking",
    confirm: "Cancel booking",
  };
}

/* ── Method and Updated by ─────────────────────────────────────────── */

const METHOD_LABEL: Record<ChangeMethod, string> = {
  qr: "QR scan",
  code: "Booking code",
  manual: "Manual",
  client_app: "Client app",
  system: "System",
};

export const methodLabel = (method: ChangeMethod | null | undefined): string => (method ? METHOD_LABEL[method] : NONE);

/** Who: a staff member by name, the client, or the system. Null where nobody was recorded. */
export function changedBy(c: Pick<StatusChange, "by" | "staff_name">): string | null {
  if (c.by === "staff") return c.staff_name ?? "Staff";
  return c.by === "client" ? "Client" : c.by === "system" ? "System" : null;
}

/**
 * Who, and when: "Mei" and "1:22pm", with the date when it was not the day of
 * the class. Apart, so a long name can be cut short and the time never is.
 */
export function updatedByParts(
  timezone: string,
  c: StatusChange | null,
  sessionStartsAt: string,
): { who: string | null; when: string | null } {
  if (!c) return { who: null, when: null };
  const day = c.at && localDay(timezone, c.at) !== localDay(timezone, sessionStartsAt) ? formatDate(timezone, c.at, "d MMM") : null;
  return { who: changedBy(c), when: [day, c.at && formatTime(timezone, c.at)].filter(Boolean).join(", ") || null };
}

/** "Mei, 1:22pm". */
export function updatedByText(timezone: string, c: StatusChange | null, sessionStartsAt: string): string {
  const { who, when } = updatedByParts(timezone, c, sessionStartsAt);
  return [who, when].filter(Boolean).join(", ") || NONE;
}

/** The whole of it, for the details panel: "QR scan, Mei, 1:22pm". */
export function updatedHow(timezone: string, c: StatusChange | null, sessionStartsAt: string): string {
  const by = updatedByText(timezone, c, sessionStartsAt);
  return [c?.method && methodLabel(c.method), by === NONE ? null : by].filter(Boolean).join(", ") || NONE;
}

/** A line of the history: what it was, and what it became. */
export const historyTitle = (c: Pick<StatusChange, "from" | "to">): string =>
  c.from ? `${STATUS_LABEL[c.from]} to ${STATUS_LABEL[c.to]}` : STATUS_LABEL[c.to];

/** "QR scan, Mei, 31 Dec, 1:22pm". The year only when it is not this one. */
export function historyLine(timezone: string, c: StatusChange, now: Date = new Date()): string {
  const sameYear = c.at && localDay(timezone, c.at).slice(0, 4) === localDay(timezone, now).slice(0, 4);
  const parts = [
    c.method && METHOD_LABEL[c.method],
    changedBy(c),
    c.at && formatDate(timezone, c.at, sameYear ? "d MMM" : "d MMM yyyy"),
    c.at && formatTime(timezone, c.at),
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Not recorded";
}

/* ── The rows ──────────────────────────────────────────────────────── */

export type AttendanceSort = "name" | "package" | "expires" | "left" | "status" | "updated";

/** What a column sorts by. Null, nothing to say, always comes after the rest. */
const SORT_KEY: Record<AttendanceSort, (r: AttendanceRow) => string | number | null> = {
  name: (r) => r.name,
  package: (r) => r.package?.name ?? null,
  expires: (r) => (r.package?.expires_at ? Date.parse(r.package.expires_at) : null),
  left: (r) => (r.package ? (r.package.remaining ?? Infinity) : null),
  status: (r) => STATUS_ORDER.indexOf(r.status),
  updated: (r) => (r.change?.at ? Date.parse(r.change.at) : null),
};

/**
 * In one column's order, up or down, by name where that ties. Late cancels are
 * always last: nobody is arriving for them.
 */
export function sortRows(rows: readonly AttendanceRow[], sort: AttendanceSort, down = false): AttendanceRow[] {
  const key = SORT_KEY[sort];
  const compare = (a: string | number, b: string | number) =>
    typeof a === "string" || typeof b === "string" ? String(a).localeCompare(String(b)) : a === b ? 0 : a < b ? -1 : 1;
  return [...rows].sort((a, b) => {
    const late = Number(a.status === "late_cancel") - Number(b.status === "late_cancel");
    if (late) return late;
    const [x, y] = [key(a), key(b)];
    const blank = Number(x === null) - Number(y === null);
    const order = blank || x === null || y === null ? blank : compare(x, y) * (down ? -1 : 1);
    return order || a.name.localeCompare(b.name);
  });
}

/**
 * The ids to show, in order, once the list has changed under someone: those
 * already showing keep their places (`before`), whatever became of them, so a
 * row just marked stays under the pointer and the keyboard. Anyone new goes in
 * after whoever comes before them in `sorted`. Null `before` starts afresh.
 * Answers with `before` itself when nothing changed.
 */
export function keepOrder(
  before: readonly string[] | null,
  sorted: readonly string[],
  exists: (id: string) => boolean,
): readonly string[] {
  if (!before) return sorted;
  const out = before.filter(exists);
  const shown = new Set(out);
  let at = 0;
  for (const id of sorted) {
    if (shown.has(id)) at = out.indexOf(id) + 1;
    else {
      out.splice(at, 0, id);
      at += 1;
    }
  }
  return out.length === before.length && out.every((id, i) => id === before[i]) ? before : out;
}

/** Whether a row answers the search: any part of the name, or the booking code. */
export function rowMatches(row: Pick<AttendanceRow, "name" | "code">, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || row.name.toLowerCase().includes(q) || row.code.toLowerCase().includes(q);
}

/** A status, everyone with a row, or the two lists beside them: cancelled bookings and the class's waitlist. */
export type AttendanceFilter = "all" | BookingStatus | "waitlist";

/** The list's pills, each with how many it holds. One that holds nobody is left out, unless it is the one chosen. */
export function filterPills(
  table: AttendanceTable,
  waiting: number,
  chosen: AttendanceFilter,
): { value: AttendanceFilter; label: string; count: number }[] {
  const statuses = STATUS_ORDER.map((s) => ({ value: s as AttendanceFilter, label: STATUS_LABEL[s], count: rowsUnder(table, s).length }));
  return [
    { value: "all" as const, label: "All", count: table.rows.length },
    ...statuses,
    { value: "waitlist" as const, label: "Waitlist", count: waiting },
  ].filter((f) => f.value === "all" || f.value === chosen || f.count > 0);
}

/**
 * The bookings under a filter. Cancelled is every booking without a row of its
 * own: an older late cancel of a member who has another is there too, its credit
 * still theirs to be returned.
 */
export function rowsUnder(table: AttendanceTable, filter: AttendanceFilter): AttendanceRow[] {
  if (filter === "cancelled") return table.cancelled;
  return filter === "all" ? table.rows : table.rows.filter((r) => r.status === filter);
}

/** How many rows a page of the list holds. */
export const PAGE_SIZE = 10;

/**
 * Whether the list as it opens is every client there is, on one page: a phone
 * then leaves out the search and the filters. Never while one of them is in use,
 * nor while anyone is under Cancelled or Waitlist, who can be reached no other way.
 */
export function seenAtOnce(
  table: Pick<AttendanceTable, "rows" | "cancelled">,
  waiting: number,
  chosen: AttendanceFilter,
  query: string,
): boolean {
  return table.rows.length <= PAGE_SIZE && table.cancelled.length === 0 && waiting === 0 && chosen === "all" && query === "";
}

/** One page of a list, and the numbers of its first and last rows. Past the end it is the last page. */
export function pageOf<T>(items: readonly T[], page: number): { items: T[]; page: number; pages: number; from: number; to: number } {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const at = Math.min(page, pages - 1);
  const shown = items.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE);
  return { items: shown, page: at, pages, from: at * PAGE_SIZE + 1, to: at * PAGE_SIZE + shown.length };
}

/* ── The calls ─────────────────────────────────────────────────────── */

const bookingPath = (role: StaffRole, bookingId: string) => `/portal/${role}/bookings/${bookingId}`;

/** Changes the status from what the page shows, and answers with the session's table as it is now. */
export function changeStatus(
  api: Api,
  role: StaffRole,
  row: Pick<AttendanceRow, "booking_id" | "status">,
  to: BookingStatus,
): Promise<{ status: BookingStatus; attendance: AttendanceTable }> {
  return api.post(`${bookingPath(role, row.booking_id)}/status`, { from: row.status, to });
}

export const fetchBookingHistory = (api: Api, role: StaffRole, bookingId: string): Promise<BookingHistory> =>
  api.get(`${bookingPath(role, bookingId)}/history`);

const REFUSALS: Record<string, string> = {
  session_not_started: "This hasn't started yet. A no-show can be marked once it has.",
};

/** A refused change, in staff's words; the server's own sentence otherwise. */
export function changeRefusal(err: unknown): string {
  const refused = permissionRefusal(err);
  if (refused) return refused;
  if (err instanceof ApiError) {
    const body = err.body as { error?: unknown; message?: unknown } | null;
    if (typeof body?.error === "string" && REFUSALS[body.error]) return REFUSALS[body.error];
    if (typeof body?.message === "string" && body.message) return body.message;
    return `Couldn't save that (HTTP ${err.status}).`;
  }
  return "Couldn't save that. Check the connection.";
}
