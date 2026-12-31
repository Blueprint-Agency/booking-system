// How leave reads on screen — the labels, the date formatting and the refusal
// sentence, shared by both "My leave" pages, the admin leave queue and the
// leave calendar. Presentation only: nothing here decides anything. Every rule
// (balance, backdating, clashes, half-day boundary) lives in the backend.

import { formatDateTime, formatPlainDay } from "./formatters";
import { permissionRefusal } from "./access-refusal";
import { ApiError } from "./api";

/** The self-service leave mount, one for both roles: leave belongs to a staff
 *  member, admin or instructor. */
export const OWN_LEAVE_PATH = "/portal/leave";

export type LeaveType = "annual" | "medical" | "study";

export type LeaveStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "withdrawn"
  | "cancelled"
  | "revoked";

export type HalfDay = "none" | "morning" | "afternoon";

/** One Leave Type's year, as `GET /portal/leave` sends it. */
export interface ApiLeaveBalance {
  type: LeaveType;
  /** The yearly figure on my profile. */
  assigned_days: number;
  /** Part of the Pool, brought in from last year. Only annual ever carries. */
  carried_days: number;
  /** What leave is drawn from this year. Normally assigned + carried, but an
   *  admin's adjustment can move it, so it is sent rather than added up here. */
  pool_days: number;
  taken_days: number;
  pending_days: number;
  remaining_days: number;
}

/** One of my own requests, as `GET /portal/leave` sends it. */
export interface ApiOwnLeaveRequest {
  id: string;
  type: LeaveType;
  start_date: string;
  end_date: string;
  half_day: HalfDay;
  days: number;
  leave_year: number;
  status: LeaveStatus;
  reason: string;
  decision_reason: string | null;
  created_at: string;
  /** The key is never sent — only whether there is a Supporting Document. */
  has_supporting_document: boolean;
}

export const LEAVE_TYPE_LABEL: Record<LeaveType, string> = {
  annual: "Annual",
  medical: "Medical",
  study: "Study",
};

export const LEAVE_STATUS_LABEL: Record<LeaveStatus, string> = {
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  cancelled: "Cancelled",
  revoked: "Revoked",
};

export const LEAVE_STATUS_TONE: Record<
  LeaveStatus,
  "warning" | "sage" | "error" | "neutral"
> = {
  pending: "warning",
  approved: "sage",
  rejected: "error",
  withdrawn: "neutral",
  cancelled: "neutral",
  revoked: "error",
};

export const STATUSES_TAKING_A_DOCUMENT: readonly LeaveStatus[] = ["pending", "approved"];

export function supportingDocumentAction(
  request: Pick<ApiOwnLeaveRequest, "type" | "status" | "has_supporting_document">,
): "open" | "attach" | null {
  if (request.type === "annual") return null;
  if (request.has_supporting_document) return "open";
  return STATUSES_TAKING_A_DOCUMENT.includes(request.status) ? "attach" : null;
}

/** Half days split the day at 1pm on the studio's clock — the same boundary the
 *  backend enforces when it decides what a booking clashes with. */
export const LEAVE_HALF_DAY_SUFFIX: Record<HalfDay, string> = {
  none: "",
  morning: " · morning",
  afternoon: " · afternoon",
};

/** The same marker where there is no room for a word — a calendar chip. */
export const LEAVE_HALF_DAY_SHORT: Record<HalfDay, string> = {
  none: "",
  morning: " (AM)",
  afternoon: " (PM)",
};

/**
 * Which half of the day a `HH:MM` start falls in, or undefined when the screen
 * has no time to offer — the form may not have asked for one yet, or it may have
 * been cleared.
 *
 * This MIRRORS the backend's `HALF_DAY_BOUNDARY_HOUR`, where the rule, the
 * straddling case and their checks live (`be/src/services/leave/rules.ts`,
 * `leaveCoversStart`). The apps are hard-decoupled, so the portal cannot import
 * it and a second copy is unavoidable — this is the only place the split is
 * named on this side. Drift here costs a 409 from the server, never a wrong
 * booking: the pickers only ever hint, and hint laxer than the rule.
 */
const AFTERNOON_FROM_HOUR = 13;

export function halfOfDay(startTime?: string): HalfDay | undefined {
  const hour = Number(/^(\d{1,2}):/.exec(startTime ?? "")?.[1]);
  if (!Number.isInteger(hour)) return undefined;
  return hour < AFTERNOON_FROM_HOUR ? "morning" : "afternoon";
}

/** One absence, as much of `GET /portal/leave-calendar` as a picker needs. */
export interface LeaveEntry {
  staff: { id: string };
  start_date: string;
  end_date: string;
  half_day: HalfDay;
}

/**
 * Who is away for any of a workshop's days, which one set of instructors
 * teaches: "none" (a whole day) when they cannot teach at least one of them,
 * else the half they are away for on a day that starts in the other half.
 */
export function awayOverDays(
  entries: readonly LeaveEntry[],
  days: readonly { date: string; startTime?: string }[],
): Map<string, HalfDay> {
  const away = new Map<string, HalfDay>();
  for (const e of entries) {
    for (const d of days) {
      if (!d.date || d.date < e.start_date || d.date > e.end_date) continue;
      const blocks = e.half_day === "none" || e.half_day === halfOfDay(d.startTime);
      if (blocks) away.set(e.staff.id, "none");
      else if (!away.has(e.staff.id)) away.set(e.staff.id, e.half_day);
    }
  }
  return away;
}

/**
 * An instructor's line in a picker: marked when they are away on the date, and,
 * when the leave read failed (`unchecked`), marked as not checked, since a
 * picker that says nothing reads as nobody being away.
 */
export function instructorOptionLabel(
  name: string,
  half: HalfDay | undefined,
  unchecked: boolean,
): string {
  if (half) return `${name} — On leave${LEAVE_HALF_DAY_SHORT[half]}`;
  return unchecked ? `${name} — leave not checked` : name;
}

/** A plain `YYYY-MM-DD` — never parsed as an instant, so no timezone shifting. */
function formatLeaveDay(day: string): string {
  return formatPlainDay(day, "d MMM yyyy");
}

export function formatLeaveDayRange(from: string, to: string): string {
  return from === to
    ? formatLeaveDay(from)
    : `${formatLeaveDay(from)} – ${formatLeaveDay(to)}`;
}

/** A session an instructor is still on over the days they asked for. */
export interface HeldSession {
  id: string;
  title: string;
  starts_at: string;
}

/** The sessions a `leave_clash` refusal names; none for any other refusal. */
export function clashingSessions(err: unknown): HeldSession[] {
  if (!(err instanceof ApiError)) return [];
  const body = err.body as { error?: string; sessions?: HeldSession[] } | null;
  return body?.error === "leave_clash" ? (body.sessions ?? []) : [];
}

/** "Vinyasa, Tue 5 Jan, 7:00pm", on the studio's clock. */
export const heldSessionLine = (timezone: string, s: HeldSession): string =>
  `${s.title}, ${formatDateTime(timezone, s.starts_at)}`;

/** The backend's refusals carry the sentence to show; fall back only if one doesn't. */
export function leaveErrorMessage(err: unknown, fallback: string): string {
  const refused = permissionRefusal(err);
  if (refused) return refused;
  if (err instanceof ApiError) {
    const body = err.body as { message?: string } | null;
    if (body && typeof body.message === "string") return body.message;
    return `${fallback} (HTTP ${err.status}).`;
  }
  return fallback;
}
