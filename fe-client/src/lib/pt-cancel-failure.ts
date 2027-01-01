import { windowRefusal } from "./cancellation-copy.ts";
import { ERROR_CODES } from "./error-codes.ts";
import { refusalSentence } from "./refusal-sentence.ts";

const TOO_LATE = "This session can no longer be cancelled in the app. Please contact the studio.";

/** Refusals that mean the session has moved on since the page was read. */
const GONE: unknown[] = [
  ERROR_CODES.cannot_cancel,
  ERROR_CODES.not_cancellable,
  ERROR_CODES.pt_request_not_found,
  ERROR_CODES.pt_session_not_found,
];

/**
 * What to tell a member whose private session cancel failed. Only a call that
 * got no answer blames the connection.
 *
 * Reads the error by shape, with no `@/` imports, so `node --test` can load it.
 */
export function ptCancelFailure(err: unknown, windowHours: number | null): string {
  const { status, body: raw } = (err && typeof err === "object" ? err : {}) as { status?: unknown; body?: unknown };
  if (typeof status !== "number") return "Couldn't cancel. Please check your connection and try again.";
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (body.error === ERROR_CODES.cancellation_window_passed) {
    // The window the server refused under is the one that applied.
    const hours = typeof body.window_hours === "number" ? body.window_hours : windowHours;
    return hours !== null ? windowRefusal("session", hours) : TOO_LATE;
  }
  if (body.error === ERROR_CODES.booking_attended) {
    return "You're marked as attended for this session, so it can't be cancelled.";
  }
  const sentence = refusalSentence(err);
  if (sentence) return sentence;
  if (GONE.includes(body.error)) return TOO_LATE;
  return status < 500
    ? "This session couldn't be cancelled. Please contact the studio."
    : "Couldn't cancel. Please try again.";
}
