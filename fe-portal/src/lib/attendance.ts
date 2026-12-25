/**
 * Correcting attendance on a roster, shared by the check-in desk and the class
 * page: marking a no-show, and taking either mark back.
 *
 * A no-show waits for the start. An Admin marks one on any class or private
 * session, an Instructor on the classes they teach. The backend decides all of
 * it, and this only says when a row offers it. Undoing goes through the manual
 * tick, which puts the row back to booked and not checked in. Neither moves a
 * credit.
 *
 * Pure but for the two calls. See attendance.test.ts.
 */
import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError, type Api } from "@/lib/api";
import type { CheckInAudience, CheckInState } from "@/lib/check-in";

/**
 * Whether No-show and its undo belong to these staff on this kind of session:
 * an Admin's on both, an Instructor's on classes. An Instructor is only ever
 * shown the sessions they teach.
 */
export function decidesNoShows(audience: CheckInAudience, kind: "class" | "pt"): boolean {
  return audience === "admin" || kind === "class";
}

/** Whether a row offers No-show: staff who may, a member not yet decided, a session that has started. */
export function offersNoShow(
  audience: CheckInAudience,
  row: { check_in_state: CheckInState },
  startsAt: string,
  now: Date,
  kind: "class" | "pt",
): boolean {
  return (
    decidesNoShows(audience, kind) &&
    row.check_in_state === "pending" &&
    now.getTime() >= new Date(startsAt).getTime()
  );
}

/** A row's two states after a mark. They move together, or a no-show taken back still reads as one. */
export function markedStates(to: "pending" | "attended" | "no_show"): {
  state: "confirmed" | "no_show";
  check_in_state: "pending" | "attended" | "no_show";
} {
  return { state: to === "no_show" ? "no_show" : "confirmed", check_in_state: to };
}

/** What marking a no-show does, said before it is done. */
export function noShowConfirmCopy(name: string) {
  return {
    title: `Mark ${name} as a no-show?`,
    body: "They booked and didn't come. Any credit or session the booking spent stays spent, and it doesn't count toward their cancellation limit. You can undo this.",
    keep: "Not now",
    confirm: "Mark as no-show",
  };
}

export function markNoShow(api: Api, audience: CheckInAudience, bookingId: string): Promise<unknown> {
  return api.post(`/portal/${audience}/bookings/${bookingId}/no-show`);
}

/** Takes a check-in or a no-show back: booked, and not checked in. */
export function undoMark(api: Api, audience: CheckInAudience, bookingId: string): Promise<unknown> {
  return api.post(`/portal/${audience}/check-in/manual`, { booking_id: bookingId, attended: false });
}

const REFUSALS: Record<string, string> = {
  session_not_started: "This hasn't started yet. A no-show can be marked once it has.",
  booking_attended: "They're checked in. Undo their check-in first.",
  not_confirmed: "This booking was already cancelled or marked a no-show.",
};

/** A refused mark or undo, in staff's words; the server's own sentence otherwise. */
export function markRefusal(err: unknown): string {
  const refused = permissionRefusal(err);
  if (refused) return refused;
  if (err instanceof ApiError) {
    const body = err.body as { error?: unknown; message?: unknown } | null;
    if (typeof body?.error === "string" && REFUSALS[body.error]) return REFUSALS[body.error];
    if (typeof body?.message === "string" && body.message) return body.message;
    return `Couldn't save that (HTTP ${err.status}).`;
  }
  return "Couldn't save that — check the connection.";
}
