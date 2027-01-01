/**
 * A slot the admin picked off the timetable grid: a local calendar day plus
 * wall-clock bounds, the shape both the new-class form and the "schedule this
 * request" dialogs seed themselves from.
 */
export type Slot = { date: string; start: string; end: string };

/** A creation page's URL carrying the slot the admin picked. */
export function slotHref(page: string, slot: Slot): string {
  return `${page}?date=${slot.date}&start=${slot.start}&end=${slot.end}`;
}

/**
 * The slot a creation page was opened with, if any. Query strings are user
 * input, so a malformed one reads as "no slot" rather than reaching a date
 * input that would silently render blank.
 */
export function slotFromParams(params: URLSearchParams): Slot | null {
  const date = params.get("date");
  const start = params.get("start");
  const end = params.get("end");
  if (!date || !start || !end) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  // A real wall clock, not just two digits either side of a colon: `24:30`
  // passes the loose shape and then renders as an empty `<input type="time">`.
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!clock.test(start) || !clock.test(end)) return null;
  return { date, start, end };
}

/**
 * What else the new-class form was opened with, beyond the slot: a Location to
 * preselect (only one of the studio's live Locations, else none), a class type
 * to preselect (the active one whose name matches, case and spaces at the ends
 * aside, else none), and whether it came from a ClassPass review item, which
 * sends staff back to the ClassPass page once the class is made.
 */
export function classPrefillFromParams(
  params: URLSearchParams,
  locations: { id: string; archivedAt?: string | null }[],
  classTypes: { id: string; name: string }[],
): { locationId: string | null; classTypeId: string | null; fromClassPass: boolean } {
  const location = params.get("location");
  const locationId =
    location && locations.some((l) => l.id === location && !l.archivedAt) ? location : null;
  const wanted = params.get("class_type")?.trim().toLowerCase();
  const classTypeId = wanted ? (classTypes.find((c) => c.name.trim().toLowerCase() === wanted)?.id ?? null) : null;
  return { locationId, classTypeId, fromClassPass: params.get("from") === "classpass" };
}

/** Where the new-class form goes once a class is made, and what it says. */
export function afterClassCreated(fromClassPass: boolean): { href: string; toast: string | null } {
  return fromClassPass
    ? {
        href: "/admin/classpass?tab=bookings",
        toast: "Class created. Any ClassPass bookings for it have been booked in.",
      }
    : { href: "/admin/schedule", toast: null };
}

// The portal's schedule surface: reading, editing and cancelling a scheduled
// event, plus the one mapping from a backend error code to the sentence an
// admin reads. Shapes mirror be/src/routes/portal/{class-detail,timetable-read,
// pt-session-detail}.ts and admin/corporate-sessions.ts.
//
// Two things live here because callers kept getting them wrong:
//
// 1. **Envelopes.** Three conventions coexist on this surface — a class or PT
//    detail is the bare body, a corporate session comes wrapped as
//    `{ corporate_session }` (snake) and its package as `{ corporatePackage }`
//    (camel). Unwrapping happens here so a screen never has to know which.
// 2. **Error copy.** One mapping serves the class and PT screens, the workshop
//    editor and the new-class form, so a room clash reads the same wherever it
//    happens.
//
// What is deliberately NOT unified: the patch payloads. The three kinds differ
// in ways that fail silently if smoothed over — PT sends `instructor_id` where
// class sends `main_instructor_id`, corporate sends a bare
// `supporting_instructor_ids` array and no pay fields at all, and a PT
// cancellation posts against the *request* id, not the session id. Each kind
// keeps its own input type so the compiler holds the difference in place.
//
// Takes the backend handle as a parameter rather than reaching for React
// context, following `catalog.ts`.

import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError, type Api } from "@/lib/api";
import type { BookingSeat, BookingSource, ClassSeats } from "@/lib/class-seats";
import type { ClassWaitlist } from "@/lib/class-waitlist";
import type { RosterContact, RosterPackage } from "@/lib/roster-package";
import type { StaffCancelPreview } from "@/lib/staff-cancel";
import type { StaffCancellation } from "@/lib/cancellations";
import { atLocalTime } from "@/lib/local-day";
import { sessionTimes } from "@/lib/session-times";
import { localClock, localDate } from "@/lib/studio-time";
import { timeClashOf, timeClashRefusal, withClashConfirm } from "@/lib/time-clash";
import {
  PACKAGE_RULE_ERROR_COPY,
  type NamedPackageRule,
  type PackageRuleInput,
} from "@/lib/package-rule";

export interface NamedRef {
  id: string;
  name: string;
}

export type ClassDifficulty = "general" | "beginner" | "intermediate" | "advanced";

export interface ScheduleClassAttendee {
  booking_id: string;
  client: NamedRef & { photo_url: string | null };
  /** An admin's read only. */
  contact?: RosterContact;
  package_kind: "credit_bundle" | "unlimited" | "trial" | "pt" | null;
  /** The package that paid, as it stands now. Optional: a server not yet redeployed does not send it. */
  package?: RosterPackage | null;
  credits_used: number;
  check_in_state: "pending" | "attended" | "no_show" | "n_a";
  code: string;
  seat: BookingSeat;
  /** `classpass` on a ClassPass booking: ClassPass paid, no package did. */
  source: BookingSource;
  /** Booked by a waitlist promotion, automatic or by staff. */
  promoted_from_waitlist: boolean;
  /** What the cancel dialog asks from; null on a row Cancel is not offered on. */
  cancel_preview: StaffCancelPreview | null;
}

/** A booking cancelled off a class, with who cancelled and where the credit went. */
export interface ScheduleClassCancelled extends StaffCancellation {
  booking_id: string;
  client: NamedRef;
  /** Set when the class was cancelled with them checked in. */
  checked_in_at?: string | null;
}

export interface ScheduleClassDetail extends ClassSeats, ClassWaitlist {
  id: string;
  lifecycle: "active" | "cancelled";
  starts_at: string;
  ends_at: string;
  class_type: NamedRef | null;
  difficulty: ClassDifficulty;
  instructor: NamedRef | null;
  main_instructor_id: string | null;
  instructor_pay_sgd: number | null;
  supporting_instructor_ids: string[];
  supporting_instructors: (NamedRef & { pay_sgd: number | null })[];
  instructor_ids: string[];
  location: NamedRef | null;
  room: NamedRef | null;
  capacity_online: number;
  capacity_waitlist: number;
  capacity_buffer: number;
  credit_cost: number;
  /** Which class packages may pay for this class, named. */
  package_rule: NamedPackageRule;
  /** Every booking holding a seat, no-shows included — the same number as `attending`. */
  booked_count: number;
  attendees: ScheduleClassAttendee[];
  /** Bookings cancelled off the class, newest first; apart from the roster, never checked in. */
  cancelled_bookings: ScheduleClassCancelled[];
  created_at: string;
  scheduled_by: NamedRef | null;
  /** The Class Series that created this class, if any. */
  series_id: string | null;
}

export interface SchedulePtAttendee {
  id: string;
  name: string;
  code: string | null;
  check_in_state: "pending" | "attended" | "no_show" | "n_a" | null;
  /** The request's client: on a manual session, the one a downgrade keeps. */
  is_requester: boolean;
  /** The package their seat was paid from, as it stands now. */
  package: { id: string; name: string | null; sessions_left: number | null } | null;
}

export interface SchedulePtDetail {
  id: string;
  /**
   * Cancellation posts against this, NOT `id`. See `cancelPtRequest`. Null once
   * the member who requested the session was permanently deleted.
   */
  pt_request_id: string | null;
  /** `portal` for a manual session staff added; null with no request. */
  origin: "member" | "portal" | null;
  lifecycle: "active" | "cancelled";
  starts_at: string;
  ends_at: string;
  session_type: "1on1" | "2on1";
  instructor: NamedRef | null;
  main_instructor_id: string;
  instructor_pay_sgd: number | null;
  supporting_instructors: (NamedRef & { pay_sgd: number | null })[];
  location: NamedRef | null;
  room: NamedRef | null;
  capacity_online: number;
  capacity_waitlist: number;
  capacity_buffer: number;
  clients: SchedulePtAttendee[];
}

export interface ScheduleCorporateSession {
  id: string;
  corporate_package_id: string;
  client_name: string;
  main_instructor_id: string;
  supporting_instructor_ids: string[];
  location_id: string | null;
  location_text: string | null;
  room_id: string | null;
  starts_at: string;
  ends_at: string;
  lifecycle: "active" | "cancelled";
  cancelled_at: string | null;
}

export interface ScheduleCorporatePackageBrief {
  id: string;
  name: string;
  status: "active" | "archived";
}

/* ------------------------------- Reads ------------------------------- */

export function fetchClassDetail(api: Api, id: string): Promise<ScheduleClassDetail> {
  return api.get<ScheduleClassDetail>(`/portal/admin/schedule/classes/${id}`);
}

/**
 * A class the signed-in instructor teaches, as their session page shows it: the
 * admin's read without pay, series or scheduling provenance. 403
 * `not_your_session` for anyone else's class.
 */
export type InstructorClassDetail = Omit<
  ScheduleClassDetail,
  | "main_instructor_id"
  | "instructor_pay_sgd"
  | "supporting_instructor_ids"
  | "supporting_instructors"
  | "instructor_ids"
  | "created_at"
  | "scheduled_by"
  | "series_id"
>;

export function fetchInstructorClass(api: Api, id: string): Promise<InstructorClassDetail> {
  return api.get<InstructorClassDetail>(`/portal/instructor/sessions/class/${id}/roster`);
}

/**
 * A private session the signed-in instructor runs, as their session page shows
 * it: the admin's read without pay. 403 `not_your_session` otherwise.
 */
export type InstructorPtDetail = Omit<SchedulePtDetail, "instructor_pay_sgd" | "supporting_instructors">;

export function fetchInstructorPt(api: Api, id: string): Promise<InstructorPtDetail> {
  return api.get<InstructorPtDetail>(`/portal/instructor/sessions/pt/${id}/roster`);
}

export function fetchPtDetail(api: Api, id: string): Promise<SchedulePtDetail> {
  return api.get<SchedulePtDetail>(`/portal/admin/schedule/pt/${id}`);
}

export async function fetchCorporateSession(
  api: Api,
  id: string,
): Promise<ScheduleCorporateSession> {
  const res = await api.get<{ corporate_session: ScheduleCorporateSession }>(
    `/portal/admin/corporate-sessions/${id}`,
  );
  return res.corporate_session;
}

/** Note the camelCase envelope — this route does not match its neighbours. */
export async function fetchCorporatePackageBrief(
  api: Api,
  id: string,
): Promise<ScheduleCorporatePackageBrief> {
  const res = await api.get<{ corporatePackage: ScheduleCorporatePackageBrief }>(
    `/portal/admin/corporate-packages/${id}`,
  );
  return res.corporatePackage;
}

/* ------------------------------- Edits ------------------------------- */

/**
 * The start and end an edit form sends: each only when the date or time fields
 * behind it were changed from what the stored instant reads as at the studio.
 * Re-sending an unchanged one would re-derive it from the wall time, and the
 * wall time cannot tell the two occurrences of an hour that falls back twice:
 * a class stored at the second would move an hour earlier on any other edit.
 */
export function changedTimes(
  timezone: string,
  stored: { starts_at: string; ends_at: string },
  form: { date: string; startTime: string; endTime: string },
): { starts_at?: string; ends_at?: string } {
  // The form has refused times with no reading already; read plainly, the server refuses them too.
  const times = sessionTimes(timezone, form, stored) ?? {
    startsAt: atLocalTime(timezone, form.date, form.startTime),
    endsAt: atLocalTime(timezone, form.date, form.endTime),
  };
  const sameDay = form.date === localDate(timezone, stored.starts_at);
  const out: { starts_at?: string; ends_at?: string } = {};
  if (!sameDay || form.startTime !== localClock(timezone, stored.starts_at)) {
    out.starts_at = times.startsAt.toISOString();
  }
  // Its day as well as its time: a start moved over midnight can take the end's day along.
  const sameEndDay = localDate(timezone, times.endsAt) === localDate(timezone, stored.ends_at);
  if (!sameDay || !sameEndDay || form.endTime !== localClock(timezone, stored.ends_at)) {
    out.ends_at = times.endsAt.toISOString();
  }
  return out;
}

/** An edit of a class: a field left out is left as it is. `classPatch` picks the ones to send. */
export interface ClassPatch {
  class_type_id?: string;
  main_instructor_id?: string;
  instructor_pay_sgd?: number | null;
  /** The whole list; one without a `pay_sgd` keeps the pay recorded for them. */
  supporting_instructors?: { instructor_id: string; pay_sgd?: number | null }[];
  location_id?: string;
  room_id?: string;
  starts_at?: string;
  ends_at?: string;
  /** Online can't drop below the members booked online. */
  capacity_online?: number;
  capacity_waitlist?: number;
  capacity_buffer?: number;
  /**
   * Saving it cancels the bookings paid by a package the class no longer
   * accepts — `previewClassRule` counts them first.
   */
  package_rule?: PackageRuleInput;
}

/** PT names the main instructor `instructor_id`, not `main_instructor_id`. */
export interface PtPatch {
  /** Left out for a manual session, whose type changes through `retypeSession`. */
  session_type?: "1on1" | "2on1";
  /** Who and their pay, each left out where nobody edited it (`rosterEdit`). */
  instructor_id?: string;
  instructor_pay_sgd?: number | null;
  /** The whole list; one without a `pay_sgd` keeps the pay recorded for them. */
  supporting_instructors?: { instructor_id: string; pay_sgd?: number | null }[];
  location_id: string;
  room_id: string;
  /** Left out when the date and times were not changed (`changedTimes`). */
  starts_at?: string;
  ends_at?: string;
}

/** Corporate takes bare supporting ids and carries no pay fields. */
export interface CorporatePatch {
  client_name: string;
  main_instructor_id: string;
  supporting_instructor_ids: string[];
  location_id: string;
  room_id: string;
  /** Left out when the date and times were not changed (`changedTimes`). */
  starts_at?: string;
  ends_at?: string;
}

/**
 * Moved past the end of a package that paid for a seat, staff are asked first:
 * those members keep their seat, but could not use a credit given back later.
 * On yes the save is sent again, saying so; on no the refusal is thrown on, and
 * its own sentence is what the form shows.
 */
export async function patchClass(
  api: Api,
  classId: string,
  input: ClassPatch,
  ask: (message: string) => boolean = (m) => window.confirm(m),
): Promise<unknown> {
  const path = `/portal/admin/schedule/classes/${classId}`;
  try {
    return await api.patch(path, input);
  } catch (err) {
    const body = err instanceof ApiError ? (err.body as { error?: string; message?: string } | null) : null;
    if (body?.error !== "packages_end_before_class" || !ask(`${body.message ?? ENDED_PACKAGES_COPY} Move it anyway?`)) throw err;
    return api.patch(path, { ...input, allow_ended_packages: true });
  }
}

const ENDED_PACKAGES_COPY = "A package that paid for this class ends before the new time.";

/**
 * How many bookings saving `rule` on this class would cancel — those paid by a
 * package it would no longer accept. Writes nothing.
 */
export async function previewClassRule(api: Api, classId: string, rule: PackageRuleInput): Promise<number> {
  const res = await api.patch<{ would_cancel: number }>(`/portal/admin/schedule/classes/${classId}`, {
    package_rule: rule,
    preview: true,
  });
  return res.would_cancel;
}

/** Moved onto a time a member on it is booked elsewhere, staff are asked first. */
export function patchPtSession(api: Api, timezone: string, sessionId: string, input: PtPatch): Promise<unknown> {
  return withClashConfirm("session", timezone, (extra) =>
    api.patch(`/portal/admin/pt-sessions/sessions/${sessionId}`, { ...input, ...extra }),
  );
}

export function patchCorporateSession(
  api: Api,
  sessionId: string,
  input: CorporatePatch,
): Promise<unknown> {
  return api.patch(`/portal/admin/corporate-sessions/${sessionId}`, input);
}

export const CLASS_CANCEL_CONFIRM =
  "Cancel this class? Every attendee's booking is cancelled, and the credits each one spent go back to their package, unless that package has been refunded.";

/**
 * What the whole-class cancel dialog says before staff confirm, a sentence or
 * two to a line: who is on it, what happens to their credits, and what follows.
 */
export function classCancelLines(role: "admin" | "instructor", booked: number, waiting: number): string[] {
  const who =
    booked === 0 ? "Nobody is booked on it." : booked === 1 ? "1 member is booked on it." : `${booked} members are booked on it.`;
  const line =
    waiting === 0
      ? ""
      : ` ${waiting === 1 ? "1 member is" : `${waiting} members are`} on its waitlist and will be taken off.`;
  return [
    who + line,
    ...(booked > 0 ? [CLASS_CANCEL_CONFIRM, "A member on an Unlimited plan spent no credit, so they only lose the place."] : []),
    `This can't be undone.${role === "instructor" ? " All admins are told." : ""}`,
  ];
}

/**
 * Cancel a class. `checkedIn` is the count staff were just shown
 * (`checkedInRefusal`): it says they are cancelling anyway, for that many. With
 * more checked in since, the backend refuses again with the new count.
 */
export function cancelClass(
  api: Api,
  classId: string,
  { role, reason, checkedIn }: { role: "admin" | "instructor"; reason: string; checkedIn: number | null },
): Promise<unknown> {
  return api.post(`/portal/${role}/schedule/classes/${classId}/cancel`, {
    ...(role === "instructor" ? { reason } : {}),
    ...(checkedIn ? { allow_checked_in: true, checked_in: checkedIn } : {}),
  });
}

/** How many are checked in to a started class the cancel was refused for, or null for any other error. */
export function checkedInRefusal(err: unknown): number | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body as { error?: string; checked_in?: number } | null;
  return body?.error === "class_has_check_ins" ? (body.checked_in ?? 1) : null;
}

/** What staff confirm before cancelling a class people are checked in to. */
export function checkedInCancelLines(role: "admin" | "instructor", checkedIn: number): string[] {
  return [
    `This class has started and ${checkedIn === 1 ? "1 member is" : `${checkedIn} members are`} checked in.`,
    "They get their credits back, as everyone booked does.",
    role === "instructor" ? "You will not be owed pay for this class." : "The instructor will not be owed pay for this class.",
  ];
}

/**
 * A refused whole-class cancel, admin's or instructor's, in words about
 * cancelling: the schedule copy speaks of editing, which is not what was asked.
 */
const CLASS_CANCEL_ERROR_COPY: Record<string, string> = {
  class_completed: "This class has ended, so it can no longer be cancelled.",
  class_not_active: "This class is already cancelled. Reload to see it.",
  not_main_instructor: "Only the class's main instructor can cancel it.",
  reason_required: "Give a reason for cancelling the class.",
};

export function classCancelErrorMessage(err: unknown, timezone: string): string {
  if (err instanceof ApiError) {
    const code = (err.body as { error?: unknown } | null)?.error;
    if (typeof code === "string" && CLASS_CANCEL_ERROR_COPY[code]) return CLASS_CANCEL_ERROR_COPY[code];
  }
  return scheduleErrorMessage(err, "Couldn't cancel the class", timezone);
}

// A private session is cancelled against its PT *request*, with the staff's
// reason: `cancelSession` in ./pt-manual, passed `SchedulePtDetail.pt_request_id`.

export function cancelCorporateSession(api: Api, sessionId: string): Promise<unknown> {
  return api.post(`/portal/admin/corporate-sessions/${sessionId}/cancel`);
}

/* ------------------------------- Error copy ------------------------------- */

// One sentence per backend error code, for every kind of scheduled event.
// `not_found` / `*_not_found` codes below are corporate-only; class and PT
// not-found codes are `class_not_found` / `pt_session_not_found` and fall
// through to the generic message.
const SCHEDULE_ERROR_COPY: Record<string, string> = {
  // A taken room and a busy instructor are one refusal, `schedule_conflict`. The
  // backend names the subject and the clashing event in `message`, which
  // `scheduleErrorMessage` prefers — this is only the fallback wording.
  schedule_conflict: "That room or instructor is already booked for an overlapping time.",
  room_location_mismatch: "That room belongs to a different location.",
  package_archived: "This corporate package is archived and can't be scheduled.",
  // The roster module refuses these for all four event kinds.
  supporting_instructor_duplicates_main: "An instructor can't be both main and supporting.",
  invalid_instructor_id: "One of those instructors is no longer available. Reload and pick again.",
  bad_time_range: "End time must be after start time.",
  package_not_found: "Corporate package not found.",
  request_not_found: "Corporate request not found.",
  not_pending: "This request is no longer pending — it may already be scheduled or cancelled.",
  not_found: "Corporate session not found.",
  not_found_or_already_cancelled:
    "This corporate session has already been cancelled. Reload the page to see where it stands.",
  corporate_request_not_scheduled:
    "This request isn't on the schedule any more, so it can't be marked attended. Reload the page to see where it stands.",
  capacity_below_bookings:
    "Online booking can't go below the members already booked online. Cancel a booking first, or add seats as buffer.",
  class_ongoing: "This class has started, so only its instructors can be changed.",
  class_completed: "This class has ended, so only its instructors can be changed.",
  // An edit may not move an upcoming class to a time that has already passed.
  starts_at_in_past:
    "A class can't be moved to a time that has already passed. Pick a date and start time still to come.",
  ends_at_must_be_after_starts_at: "End time must be after start time.",
  package_expires_before_session:
    "The package paying for this session runs out before that time. Choose an earlier time.",
  // A class's or series' Package rule.
  ...PACKAGE_RULE_ERROR_COPY,
};

/**
 * Admin-readable copy for a failed schedule read, save or cancel. `fallback`
 * names the action for codes with no copy of their own ("Save failed (HTTP
 * 500).").
 *
 * A `message` in the body wins: a scheduling clash is the one refusal where only
 * the backend knows WHO is double-booked and by which event, so it composes the
 * sentence and this passes it through.
 */
export function scheduleErrorMessage(err: unknown, fallback: string, timezone: string): string {
  if (!(err instanceof ApiError)) return "Network error";
  const refused = permissionRefusal(err);
  if (refused) return refused;
  // A member on it is booked elsewhere then, and staff chose not to go ahead.
  const clash = timeClashOf(err);
  if (clash) return timeClashRefusal(clash, timezone);
  const body = err.body as { error?: string; message?: string } | null;
  if (typeof body?.message === "string" && body.message) return body.message;
  const known = body?.error ? SCHEDULE_ERROR_COPY[body.error] : undefined;
  return known ?? `${fallback} (HTTP ${err.status}).`;
}
