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

/** What a choice does with the credit and the place, under its name in the menu. */
export function choiceDetail(c: StatusChoice, unit: Unit): string | undefined {
  // Coming is what the credit was spent on: nothing changes, and nothing is said.
  if (c.to === "attended") return undefined;
  const credit =
    c.credit === "none"
      ? `no ${unit} was spent`
      : c.credit === "kept"
        ? `${counted(c.credits, unit)} ${c.credits === 1 ? "stays" : "stay"} used`
        : `${counted(c.credits, unit)} returned${c.package_ended ? ", but the package has ended" : ""}`;
  if (c.to === "booked") return `Takes the mark back, ${credit}`;
  return upper(c.frees_place ? `Frees the place, ${credit}` : credit);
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

export type AttendanceSort = "name" | "attended";

const byName = (a: AttendanceRow, b: AttendanceRow) => a.name.localeCompare(b.name);

/**
 * By name, or in the order members were marked attended with the rest after them
 * by name. Late cancels are always last: nobody is arriving for them.
 */
export function sortRows(rows: readonly AttendanceRow[], sort: AttendanceSort): AttendanceRow[] {
  const arrived = (r: AttendanceRow) => (r.status === "attended" ? (r.attended_at ? Date.parse(r.attended_at) : Infinity) : null);
  return [...rows].sort((a, b) => {
    const late = Number(a.status === "late_cancel") - Number(b.status === "late_cancel");
    if (late || sort === "name") return late || byName(a, b);
    const [x, y] = [arrived(a), arrived(b)];
    if (x === null || y === null) return Number(x === null) - Number(y === null) || byName(a, b);
    return x === y ? byName(a, b) : x - y;
  });
}

/** Whether a row answers the search: any part of the name, or the booking code. */
export function rowMatches(row: Pick<AttendanceRow, "name" | "code">, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || row.name.toLowerCase().includes(q) || row.code.toLowerCase().includes(q);
}

export type AttendanceFilter = "all" | "booked" | "attended" | "no_show" | "late_cancel";

/** The totals over the table, which are also what it can be narrowed to. */
export function filterTabs(table: Pick<AttendanceTable, "rows" | "totals">): { value: AttendanceFilter; label: string; count: number }[] {
  const { booked, attended, no_show, late_cancel } = table.totals;
  return [
    { value: "all", label: "All", count: table.rows.length },
    { value: "booked", label: STATUS_LABEL.booked, count: booked },
    { value: "attended", label: STATUS_LABEL.attended, count: attended },
    { value: "no_show", label: STATUS_LABEL.no_show, count: no_show },
    { value: "late_cancel", label: STATUS_LABEL.late_cancel, count: late_cancel },
  ];
}

/**
 * The bookings a filter shows: those with the status now, and those that had it
 * at any time since the filter was pressed (`before`). A row just marked stays
 * where the eye and the keyboard are until the filter is pressed again.
 * Answers with `before` itself when there is nobody new.
 */
export function heldByFilter(
  rows: readonly Pick<AttendanceRow, "booking_id" | "status">[],
  filter: AttendanceFilter,
  before: ReadonlySet<string>,
): ReadonlySet<string> {
  const fresh = rows.filter((r) => r.status === filter && !before.has(r.booking_id));
  return fresh.length === 0 ? before : new Set([...before, ...fresh.map((r) => r.booking_id)]);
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
