// Wire shape for the admin PT-request triage queue.
// Mirrors be/src/routes/portal/pt-request-routes.ts `ptRequestJson()`.
import { formatShortDateTime, formatShortDay } from "./formatters";
import { sessionTypeLabel } from "./pt-manual";
import type { StatusKey } from "./status";

export type PtStatus =
  | "pending"
  | "scheduled"
  | "cancelled_before_scheduled"
  | "cancelled_after_scheduled"
  | "attended";
export type PtRefundOutcome = "session_returned" | "forfeited" | "n_a" | null;

/**
 * A slot the member proposed. Members propose a start time only, so `end_time`
 * is null on new requests; older ones carry the end they were made with.
 * Times are Postgres `time`, HH:MM:SS.
 */
export interface PtProposedSlot {
  proposed_date: string;
  start_time: string;
  end_time: string | null;
}

const hhmm = (t: string) => t.slice(0, 5);

/** "09:00", or "09:00–10:00" on an older request that proposed an end. */
export function ptSlotTime(s: PtProposedSlot): string {
  return s.end_time ? `${hhmm(s.start_time)}–${hhmm(s.end_time)}` : hhmm(s.start_time);
}

/**
 * "Thu 3 Apr, 09:00": a proposed slot as staff read it, with the year when it
 * is not the studio's current one. The day is the day proposed in every zone.
 */
export function ptSlotLabel(timezone: string, s: PtProposedSlot): string {
  return `${formatShortDay(timezone, s.proposed_date)}, ${ptSlotTime(s)}`;
}

/** Start as HH:MM, for prefilling a scheduling form. */
export function ptSlotStart(s: PtProposedSlot): string {
  return hhmm(s.start_time);
}

/**
 * Whether a time staff are about to schedule is none of the member's proposals:
 * no slot on that date starting at that time — and, on an older request whose
 * slots carry an end, ending then too. Then the scheduling form offers a note
 * to the member saying why. A request with nothing proposed (a manual
 * session's) has nothing to be off.
 */
export function ptOffProposal(
  slots: PtProposedSlot[],
  date: string,
  startTime: string,
  endTime: string,
): boolean {
  if (slots.length === 0) return false;
  return !slots.some(
    (s) =>
      s.proposed_date === date &&
      ptSlotStart(s) === startTime &&
      (s.end_time === null || hhmm(s.end_time) === endTime),
  );
}

/**
 * What is wrong with a Book in advance window an admin is about to save, or
 * null. The server refuses a minimum past the maximum
 * (`min_book_in_advance_after_max`); this says so before the request is sent.
 */
export function ptBookingWindowProblem(minDays: number, maxDays: number): string | null {
  const whole = (n: number) => Number.isInteger(n) && n >= 1 && n <= 365;
  if (!whole(minDays) || !whole(maxDays)) return "Both must be whole days between 1 and 365.";
  if (minDays > maxDays) return "The minimum can't be more days ahead than the maximum.";
  return null;
}

/** Under an instructor picker for PT that has nobody in it. */
export const NO_PT_INSTRUCTORS =
  "No instructor can be chosen for PT sessions. Turn on Manage PT sessions for one on the Staff page.";

/**
 * Who the scheduling form starts on: the package's Bound Instructor while they
 * can be chosen for PT, else nobody (""), so an admin always says who runs it.
 * One archived or switched off is not quietly replaced by another name.
 */
export function ptInitialInstructor(
  bound: { id: string } | null,
  offered: { id: string }[],
): string {
  return bound && offered.some((i) => i.id === bound.id) ? bound.id : "";
}

/**
 * Who an existing session's Main instructor picker lists: whoever can be chosen
 * for PT, and everyone `alreadyOn` it, Main or supporting, who may run it
 * whatever their switch says since.
 */
export function ptMainChoices<T extends { id: string; name: string }>(offered: T[], alreadyOn: T[]): T[] {
  return [...alreadyOn.filter((on) => !offered.some((i) => i.id === on.id)), ...offered];
}

/**
 * Why a session can't be scheduled yet, naming the first choice still to make,
 * or null. An Instructor runs the session themselves, so is not asked who does.
 */
export function ptScheduleProblem(
  f: { instructorId: string; locationId: string; roomId: string },
  role: "admin" | "instructor",
): string | null {
  if (role === "admin" && !f.instructorId) return "Pick an instructor to run this session.";
  if (!f.locationId) return "Pick a location.";
  if (!f.roomId) return "Pick a room.";
  return null;
}

/** What staff write to the member, trimmed; null when there is nothing to send. */
export function ptNoteOrNull(note: string): string | null {
  return note.trim() || null;
}

/**
 * End as HH:MM, for prefilling a scheduling form: the proposed end where there
 * is one, else an hour after the start for staff to adjust.
 */
export function ptSlotEnd(s: PtProposedSlot): string {
  if (s.end_time) return hhmm(s.end_time);
  const [h, m] = s.start_time.split(":").map(Number);
  const end = Math.min(h * 60 + m + 60, 23 * 60 + 59);
  return `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`;
}

/** The preferred class type's name, or "Any class type". */
export function ptClassTypeName(classType: { name: string } | null): string {
  return classType?.name ?? "Any class type";
}

export interface ApiPtRequest {
  id: string;
  status: PtStatus;
  session_type: "1on1" | "2on1";
  message: string | null;
  // Staff's note to the member when the time scheduled was not one they proposed.
  schedule_note: string | null;
  // Staff's reason for cancelling, as the member sees it.
  cancel_note: string | null;
  // `portal` marks a manual session staff created with no member request.
  origin: "member" | "portal";
  created_at: string;
  // Null on a manual session's request, which is never pending.
  expires_at: string | null;
  resolved_at: string | null;
  refund_outcome: PtRefundOutcome;
  client: { id: string; name: string; email: string; photo_url: string | null };
  // The member's preferred class type; null when they asked for "any".
  class_type: { id: string; name: string } | null;
  location: { id: string; name: string };
  // Only present for 2on1. clientId is null when the partner isn't a member yet.
  co_client: { clientId: string | null; name: string | null; email: string | null } | null;
  // The instructor the member bought these sessions with. Null means the
  // package is open to any of them.
  bound_instructor: { id: string; name: string } | null;
  slots: PtProposedSlot[];
  session: {
    id: string;
    starts_at: string;
    ends_at: string;
    instructor_name: string | null;
    room_name: string | null;
  } | null;
}

export type PtFilter = "pending" | "scheduled" | "cancelled" | "attended" | "all";

export const PT_FILTER_LABEL: Record<PtFilter, string> = {
  pending: "Pending",
  scheduled: "Scheduled",
  cancelled: "Cancelled",
  attended: "Attended",
  all: "All",
};

/** The request's state in `lib/status.ts`, its word and colour. */
export const PT_STATUS: Record<PtStatus, StatusKey> = {
  pending: "pending",
  scheduled: "scheduled",
  cancelled_before_scheduled: "cancelled",
  cancelled_after_scheduled: "cancelled",
  attended: "attended",
};

/**
 * What a cancel did with the session held, or null. A PT request holds
 * sessions, not money: "refunded" is kept for money going back through Stripe.
 */
export function ptSessionOutcome(r: Pick<ApiPtRequest, "status" | "refund_outcome">): string | null {
  if (r.refund_outcome === "forfeited") return "Forfeited";
  if (r.refund_outcome === "session_returned" || r.status === "cancelled_before_scheduled") return "Returned";
  return null;
}

/** The tab a request sits on now: where a link to it has to open the list. */
export function ptFilterFor(r: ApiPtRequest): PtFilter {
  const tabs: PtFilter[] = ["pending", "scheduled", "cancelled", "attended"];
  return tabs.find((f) => ptInFilter(r, f)) ?? "all";
}

export function ptInFilter(r: ApiPtRequest, f: PtFilter): boolean {
  if (f === "all") return true;
  if (f === "cancelled") {
    return (
      r.status === "cancelled_before_scheduled" ||
      r.status === "cancelled_after_scheduled"
    );
  }
  return r.status === f;
}

/** Who the second person of a 2-on-1 is, and whether they still need an account; null on a 1-on-1. */
function ptPartnerWords(r: Pick<ApiPtRequest, "session_type" | "co_client">): string | null {
  if (r.session_type !== "2on1") return null;
  const name = r.co_client?.name ?? r.co_client?.email;
  if (!r.co_client?.clientId) return name ? `Partner ${name} needs an account` : "Partner needs an account";
  return name ? `Partner ${name}` : null;
}

/**
 * A request as its row says it: what was asked for, when, and who with. The
 * time is the session's once there is one, and the first proposed slot before.
 * A manual session had no request from the member (no proposed slots, class type
 * or message), so it reads "manual" and names who and where it was put on.
 */
export function ptRequestSummary(
  timezone: string,
  r: Pick<ApiPtRequest, "origin" | "session_type" | "class_type" | "slots" | "co_client" | "bound_instructor" | "session">,
): { what: string; when: string | null; who: string | null } {
  const manual = r.origin === "portal";
  const first = r.slots[0];
  const more = r.slots.length - 1;
  const instructor = r.session?.instructor_name ?? r.bound_instructor?.name;
  return {
    what: `${sessionTypeLabel(r.session_type)}, ${manual ? "manual" : ptClassTypeName(r.class_type)}`,
    when: r.session
      ? formatShortDateTime(timezone, r.session.starts_at)
      : first
        ? `${ptSlotLabel(timezone, first)}${more > 0 ? ` and ${more} more` : ""}`
        : null,
    who:
      [ptPartnerWords(r), instructor && `with ${instructor}`, r.session?.room_name]
        .filter(Boolean)
        .join(", ")
        .replace(/^with/, "With") || null,
  };
}

export function ptPartnerDisplay(r: Pick<ApiPtRequest, "co_client">): string {
  if (!r.co_client) return "–";
  if (r.co_client.clientId) return r.co_client.name ?? "Existing member";
  return [r.co_client.name, r.co_client.email].filter(Boolean).join(", ") || "–";
}
