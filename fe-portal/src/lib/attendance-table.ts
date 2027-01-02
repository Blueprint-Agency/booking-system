/**
 * The attendance table: one row per member on a class or private session, each
 * with an editable Status. Shared by the Attendance page and the class page.
 *
 * What a booking's Status is, and what it may be changed to now, is the
 * backend's to decide (`be/src/services/bookings/status.ts`): a row arrives with
 * its choices. This file words them, sorts and searches the rows, and sends the
 * change.
 *
 * Pure but for the one call. See attendance-table.test.ts.
 */
import { permissionRefusal } from "./access-refusal";
import { ApiError, type Api } from "./api";
import type { StaffCancellation } from "./cancellations";
import type { BookingSource, StaffRole } from "./class-seats";
import { formatDate, formatTime } from "./formatters";
import { localDay } from "./local-day";
import type { RosterContact, RosterPackage } from "./roster-package";
import type { SelectMenuOption } from "./select-menu";

export type BookingStatus = "booked" | "attended" | "no_show" | "late_cancel" | "cancelled";
export type ChangeMethod = "qr" | "code" | "manual" | "client_app" | "system";

/** Why a credit that would be taken or returned can't be. */
export type NoCreditReason = "no_package" | "package_refunded" | "package_ended" | "package_empty" | "package_on_hold";

/** Something a booking may be changed to, and what that does. */
export interface StatusChoice {
  to: BookingStatus;
  /** What becomes of what the booking spent: `taken` again where a cancel had returned it, `none` when nothing moves. */
  credit: "kept" | "returned" | "taken" | "none";
  credits: number;
  frees_place: boolean;
  /** The credit goes back to a package already over, where it can't be used. */
  package_ended: boolean;
  /** Asked about before it is saved. */
  confirm: boolean;
  // The rest is absent from an older backend, which never brings a booking back.
  /** With `credit` `none`: why, where something would have moved. */
  no_credit?: NoCreditReason | null;
  /** It starts the clock of a package not started yet. */
  starts_package?: boolean;
  /** A place on the class is taken again. */
  takes_place?: boolean;
  /** ... and none is free. */
  full?: boolean;
  /** ... and the member is on the class already, by this booking. */
  other_booking?: { booking_id: string; code: string; status: BookingStatus } | null;
  /** ... and the member is blocked, so not before they are unblocked. */
  member_blocked?: boolean;
  /** Attended before attendance opens, or a No-show before the class starts. */
  early?: boolean;
}

/** From an older backend: a change staff would look for that it can't make yet, and why. */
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
  /** What it may be changed to. Absent from an older backend, whose `choices` and `blocked` say it. */
  options?: StatusChoice[];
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

/** What a booking may be changed to, from either backend. */
export const choicesOf = (row: Pick<AttendanceRow, "options" | "choices">): StatusChoice[] => row.options ?? row.choices;

/** Why no credit moves: "{the package} has ended". */
function noCreditReason(reason: NoCreditReason, pkg: string): string {
  switch (reason) {
    case "no_package":
      return "no package is recorded";
    case "package_refunded":
      return `${pkg} was refunded`;
    case "package_ended":
      return `${pkg} has ended`;
    case "package_empty":
      return `${pkg} has too few left`;
    case "package_on_hold":
      return `${pkg} is on hold`;
  }
}

/** What a choice does with the credit, under its name in the menu. The question that follows says the rest. */
export function choiceDetail(c: StatusChoice, unit: Unit): string | undefined {
  // Coming is what the credit was spent on, and an undo moves nothing: nothing is said.
  if (!c.takes_place && (c.to === "attended" || c.to === "booked")) return undefined;
  if (c.member_blocked) return "Member is blocked";
  if (c.other_booking) return "Already on this class";
  if (c.no_credit) return `No ${unit} ${c.to === "cancelled" ? "returned" : "taken"}: ${noCreditReason(c.no_credit, "the package")}`;
  if (c.credit === "none") return `No ${unit} spent`;
  const credit = c.credits === 1 ? upper(unit) : `${c.credits} ${counted(c.credits, unit)}`;
  if (c.credit === "kept") return `${credit} used`;
  if (c.credit === "taken") return `${credit} taken again`;
  return `${credit} returned${c.package_ended ? ", but the package has ended" : ""}`;
}

/** The order the menu lists them in, whatever is offered. */
const STATUS_ORDER: readonly BookingStatus[] = ["booked", "attended", "no_show", "late_cancel", "cancelled"];

/** The Status menu: what it is now, and what may be chosen. Empty when it can't be changed. An older backend's `blocked` is listed with its reason. */
export function statusMenuOptions(
  row: Pick<AttendanceRow, "status" | "options" | "choices" | "blocked">,
  unit: Unit,
  timezone: string,
  now?: Date,
): SelectMenuOption[] {
  const choices = choicesOf(row);
  if (choices.length + row.blocked.length === 0) return [];
  return [
    { value: row.status, label: STATUS_LABEL[row.status] },
    ...choices.map((c) => ({ value: c.to, label: STATUS_LABEL[c.to], detail: choiceDetail(c, unit) })),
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
  /** Null where it can't be done from here, and the question is an answer. */
  confirm: string | null;
}

/**
 * What a change does, said before it is saved. `started`: the class or session
 * has started, so a place on it is nobody's to give up or take.
 */
export function confirmCopy(
  row: Pick<AttendanceRow, "name" | "status" | "package"> & { cancellation?: Pick<StaffCancellation, "cancelled_by"> | null },
  c: StatusChoice,
  unit: Unit,
  { role = "admin", started = false }: { role?: StaffRole; started?: boolean } = {},
): ConfirmCopy {
  const credits = counted(c.credits, unit);
  const pkg = row.package?.name ?? "their package";
  const session = unit === "credit" ? "class" : "session";
  const notYet = c.early ? `This ${session} hasn't started yet.` : "";
  const say = (...sentences: string[]) => sentences.filter(Boolean).join(" ");
  // Who cancelled it, on a change that undoes that.
  const by = row.cancellation?.cancelled_by;
  const cancelledBy = by === "member" ? "They cancelled it themselves." : by === "automatic" ? "It was cancelled automatically." : "";
  const staysUsed = `The ${credits} ${c.credits === 1 ? "stays" : "stay"} used.`;
  const without = (what: string) => `No ${unit} ${what}.${c.no_credit ? ` ${upper(noCreditReason(c.no_credit, pkg))}.` : ""}`;
  const again = say(
    c.credit === "taken" ? `Takes ${c.credits} ${credits} from ${pkg}.` : c.credit === "kept" ? staysUsed : without("is taken"),
    c.starts_package ? `This starts ${pkg}.` : "",
  );
  if (c.takes_place) {
    if (c.member_blocked) {
      return { title: `${row.name} is blocked`, body: "This member is blocked. Unblock them first.", keep: "Close", confirm: null };
    }
    if (c.other_booking) {
      return {
        title: `${row.name} is already on this class`,
        body: `Their other booking, ${c.other_booking.code}, is marked ${STATUS_LABEL[c.other_booking.status]}. Change that one instead, so they aren't booked twice.`,
        keep: "Close",
        confirm: null,
      };
    }
    if (c.full && role === "instructor") {
      return {
        title: "This class is full",
        body: `${row.name}'s place has been filled. Ask an admin to bring them back.`,
        keep: "Close",
        confirm: null,
      };
    }
    const [title, confirm] = {
      booked: [`Put ${row.name} back on this class?`, "Put back"],
      attended: [`Mark ${row.name} as attended?`, "Mark as attended"],
      no_show: [`Mark ${row.name} as a no-show?`, "Mark as no-show"],
    }[c.to as "booked" | "attended" | "no_show"];
    const full = c.full ? "The class is full. This adds one more person." : "";
    const place = started || c.full ? "" : "They get a place again.";
    return { title, body: say(cancelledBy, notYet, full, again, place), keep: "Not now", confirm };
  }
  if (row.status === "cancelled") {
    return {
      title: `Mark ${row.name} as a late cancel?`,
      body: say(cancelledBy, again),
      keep: "Not now",
      confirm: "Mark as late cancel",
    };
  }
  if (c.to === "attended") {
    return { title: `Mark ${row.name} as attended?`, body: say(notYet, "You can change it back."), keep: "Not now", confirm: "Mark as attended" };
  }
  const undone =
    row.status === "attended" ? "Their attended mark is taken back." : row.status === "no_show" ? "The no-show is taken back." : "";
  const freed = started ? "" : "Their place is freed.";
  const back =
    c.credit === "returned"
      ? `${c.credits} ${credits} ${c.credits === 1 ? "goes" : "go"} back to ${pkg}${c.package_ended ? ", which has ended, so it can't be used unless you extend it" : ""}.`
      : c.no_credit
        ? without("goes back")
        : `No ${unit} was spent, so there is nothing to return.`;
  if (c.to === "no_show") {
    return {
      title: `Mark ${row.name} as a no-show?`,
      body: say(notYet, c.credit === "none" ? `No ${unit} was spent.` : staysUsed, "You can change it back."),
      keep: "Not now",
      confirm: "Mark as no-show",
    };
  }
  if (c.to === "late_cancel") {
    return {
      title: `Mark ${row.name} as a late cancel?`,
      body: say(undone, freed, c.credit === "none" ? `No ${unit} was spent.` : staysUsed),
      keep: "Not now",
      confirm: "Mark as late cancel",
    };
  }
  if (row.status === "late_cancel") {
    return {
      title: c.credit === "returned" ? `Return ${row.name}'s ${credits}?` : `Change ${row.name} to Cancelled?`,
      body: back,
      keep: "Not now",
      confirm: c.credit === "returned" ? `Return ${credits}` : "Change to Cancelled",
    };
  }
  return {
    title: `Cancel ${row.name}'s booking?`,
    body: say(undone, freed, back),
    keep: "Keep booking",
    confirm: "Cancel booking",
  };
}

export const hasStarted = (startsAt: string, now: number = Date.now()): boolean => Date.parse(startsAt) <= now;

/**
 * Whether the question's button is the red one. A No-show is, but for putting
 * right what was recorded of a class that has started. So are the two cancels,
 * and not returning a credit, nor putting somebody on the class.
 */
export function confirmInRed(from: BookingStatus, to: BookingStatus, started: boolean): boolean {
  if (to === "no_show") return !started || from === "booked";
  return to === "late_cancel" || (to === "cancelled" && from !== "late_cancel");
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
 * the class. Apart, so the time can go on a line of its own under a name.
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

/* ── The call ──────────────────────────────────────────────────────── */

const bookingPath = (role: StaffRole, bookingId: string) => `/portal/${role}/bookings/${bookingId}`;

/**
 * Changes the status from what the page shows, and answers with the session's
 * table as it is now. What the question said goes with it, so the backend makes
 * that change or none: what becomes of the credit, and that the class is full.
 */
export function changeStatus(
  api: Api,
  role: StaffRole,
  row: Pick<AttendanceRow, "booking_id" | "status">,
  choice: StatusChoice,
  extra: { allow_clash?: true } = {},
): Promise<{ status: BookingStatus; attendance: AttendanceTable }> {
  return api.post(`${bookingPath(role, row.booking_id)}/status`, {
    from: row.status,
    to: choice.to,
    ...(choice.confirm ? { credit: choice.credit } : {}),
    ...(choice.takes_place && choice.full ? { overbook: true } : {}),
    ...extra,
  });
}

/**
 * A change just refused, as `now`, the same row read again, has it: the class may
 * have filled, or the package run out, so the question says what is true now.
 * The row as it was where the change is no longer there to be made.
 */
export function askAgain<P extends { row: AttendanceRow; choice: StatusChoice }>(pending: P, now: AttendanceRow | undefined): P {
  const choice = now?.status === pending.row.status ? choicesOf(now).find((c) => c.to === pending.choice.to) : undefined;
  return now && choice ? { ...pending, row: now, choice } : pending;
}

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
