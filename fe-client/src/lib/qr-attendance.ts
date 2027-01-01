/**
 * What an open booking QR does while the desk scans it: what the server's
 * answer means, how often to ask, and what to tell the member.
 *
 * Pure: no React, no fetch and no `@/` imports, so `node --test` can load it
 * (`qr-attendance.test.ts`). `use-attendance-watch.ts` does the asking.
 */
import { formatClassTime, formatDate, localDate } from "./studio-time.ts";

export type RefusalReason = "not_open" | "closed" | "booking_cancelled" | "session_cancelled" | "other";

/** `GET /me/bookings/:id/attendance`. */
export interface AttendanceRead {
  state: "pending" | "attended" | "no_show" | "n_a";
  marked_at: string | null;
  /** The server's clock at this read: what a `since` is told from. */
  now: string;
  /** The latest refused scan after the `since` that was asked from. */
  refused: { reason: RefusalReason; at: string; opens_at?: string } | null;
}

export type QrOutcome =
  | { kind: "attended"; markedAt: string | null }
  | { kind: "refused"; reason: RefusalReason; at: string; opensAt: string | null; readAt: string };

/** What a read settles, or null while the QR should stay up. */
export function outcomeOf(read: AttendanceRead): QrOutcome | null {
  if (read.state === "attended") return { kind: "attended", markedAt: read.marked_at };
  if (!read.refused) return null;
  const { reason, at, opens_at } = read.refused;
  return { kind: "refused", reason, at, opensAt: opens_at ?? null, readAt: read.now };
}

/**
 * What the screen shows after a read, given what it showed before. A result is
 * not the end: a refused member may still be marked at the desk, and a mark may
 * be taken back, which brings the QR back.
 */
export function outcomeAfter(shown: QrOutcome | null, read: AttendanceRead): QrOutcome | null {
  const news = outcomeOf(read);
  if (news?.kind === "attended" && shown?.kind === "attended") return shown;
  return news ?? (shown?.kind === "refused" ? shown : null);
}

/**
 * The `since` to ask from: the moment the QR opened, on the server's clock, so
 * that a refusal from before it is never shown. `openForMs` is how long it has
 * been open by this phone's own count, so a wrong clock on the phone changes
 * nothing.
 */
export function sinceOpened(serverNow: string, openForMs: number): string {
  return new Date(new Date(serverNow).getTime() - Math.max(0, openForMs)).toISOString();
}

/**
 * How often to ask. A class shares the studio's wifi, and its address has a
 * share of the server's budget for these (`be/src/middleware/rate-limit.ts`):
 * quickly while the scan is likely, slower after, and not for ever.
 */
export const POLL = {
  fastMs: 2_500,
  fastForMs: 30_000,
  steadyMs: 3_000,
  steadyForMs: 3 * 60_000,
  slowMs: 10_000,
  stopAfterMs: 10 * 60_000,
  longestBackOffMs: 30_000,
  /** The least to wait once told there have been too many requests. */
  rateLimitedMs: 15_000,
  /**
   * A read unanswered this long is given up, so that one lost on a poor
   * connection does not hold up the next. Past the server's own 5 s queue.
   */
  readDeadlineMs: 8_000,
} as const;

/**
 * How long to wait before the next read, or null to stop asking. `watchedMs` is
 * how long the QR has been in front of the member, counted afresh each time the
 * page comes back into view; `failures` is how many reads in a row failed. Once
 * `attended` shows, only a mark taken back is left to learn: the slow pace.
 */
export function pollDelay(watchedMs: number, failures = 0, rateLimited = false, attended = false): number | null {
  if (watchedMs >= POLL.stopAfterMs) return null;
  const pace = attended ? POLL.slowMs : watchedMs < POLL.fastForMs ? POLL.fastMs : watchedMs < POLL.steadyForMs ? POLL.steadyMs : POLL.slowMs;
  if (failures === 0) return pace;
  const backedOff = Math.min(POLL.longestBackOffMs, pace * 2 ** failures);
  return rateLimited ? Math.max(backedOff, POLL.rateLimitedMs) : backedOff;
}

/**
 * Whether a failed read may go better next time: no answer at all, a busy or
 * broken server. A refusal of the booking itself will not change.
 */
export const worthAskingAgain = (status: number | null): boolean =>
  status === null || status === 408 || status === 429 || status >= 500;

/** The booking whose QR is on screen. */
export interface WatchedSession {
  name: string;
  startsAt: string;
  kind: "class" | "pt";
}

export interface ResultWords {
  title: string;
  detail: string;
  note: string;
}

function refusalLine(
  timezone: string,
  noun: string,
  outcome: Extract<QrOutcome, { kind: "refused" }>,
): string {
  switch (outcome.reason) {
    case "not_open": {
      const opens = outcome.opensAt;
      if (!opens) return "Attendance isn't open yet.";
      const time = formatClassTime(timezone, opens);
      return localDate(timezone, opens) === localDate(timezone, outcome.readAt)
        ? `Attendance opens at ${time}.`
        : `Attendance opens on ${formatDate(timezone, opens)} at ${time}.`;
    }
    case "closed":
      return `The day of this ${noun} has passed.`;
    case "booking_cancelled":
      return "This booking was cancelled.";
    case "session_cancelled":
      return `This ${noun} was cancelled.`;
    // The desk's other reasons are not the member's to read.
    default:
      return "We couldn't mark your attendance from that scan.";
  }
}

/** What the screen says in place of the QR. */
export function resultWords(timezone: string, session: WatchedSession, outcome: QrOutcome): ResultWords {
  const noun = session.kind === "pt" ? "session" : "class";
  if (outcome.kind === "attended") {
    const marked = outcome.markedAt ? `Marked at ${formatClassTime(timezone, outcome.markedAt)}. ` : "";
    return {
      title: "Attended",
      detail: `${session.name}, ${formatClassTime(timezone, session.startsAt)}`,
      note: `${marked}Enjoy your ${noun}.`,
    };
  }
  return { title: "Not marked", detail: refusalLine(timezone, noun, outcome), note: "Please speak to the front desk." };
}

/** The same, as one line for a screen reader. */
export function announcement({ title, detail, note }: ResultWords): string {
  return [title, detail, note].map((part) => (part.endsWith(".") ? part : `${part}.`)).join(" ");
}
