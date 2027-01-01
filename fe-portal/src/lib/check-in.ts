/**
 * The check-in desk: what the backend's check-in surface returns, and
 * the few decisions the page makes on its own — which session to open on, and
 * whether a QR the camera keeps seeing is a new scan.
 *
 * Every rule about WHETHER a booking may be checked in (the Check-in Window,
 * cancelled bookings, an instructor's own sessions) is the backend's. The page
 * shows the server's `message` for a refusal rather than composing its own.
 *
 * Pure: no React, no fetch. See check-in.test.ts.
 */
import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError } from "@/lib/api";
import { formatDate, formatTime } from "@/lib/formatters";
import type { RosterContact, RosterPackage } from "@/lib/roster-package";

/** Which mount of the surface the page talks to. */
export type CheckInAudience = "admin" | "instructor";

export type CheckInState = "pending" | "attended" | "no_show" | "n_a";
export type CheckInMethod = "qr" | "code" | "manual";

export interface CheckInRosterRow {
  booking_id: string;
  client_id: string;
  name: string;
  photo_url: string | null;
  code: string;
  state: "confirmed" | "no_show";
  check_in_state: CheckInState;
  method: CheckInMethod | null;
  checked_in_at: string | null;
  /** The seat a class booking holds; null on a private session. */
  seat?: "online" | "buffer" | "overbook" | null;
  /** The booking came from the class's waitlist. */
  promoted_from_waitlist?: boolean;
  /** `classpass` for a booking ClassPass paid for. */
  source?: "direct" | "classpass";
  /** The package that paid, as it stands now. Optional: a server not yet redeployed does not send it. */
  package?: RosterPackage | null;
  /** On a 2-on-1, the member whose package paid for this seat too. */
  covered_by?: string | null;
  /** The admin desk's only. */
  contact?: RosterContact;
}

/** A member still waiting for a seat on a class, in queue order. */
export interface CheckInWaitingRow {
  entry_id: string;
  client_id: string;
  name: string;
  position: number;
}

export interface CheckInSession {
  kind: "class" | "pt";
  id: string;
  name: string;
  starts_at: string;
  ends_at: string;
  check_in_opens_at: string;
  location: { id: string; name: string } | null;
  room: { id: string; name: string } | null;
  instructor: { id: string; name: string } | null;
  roster: CheckInRosterRow[];
  /** The class's live waitlist — empty once the class has started, and on a private session. */
  waitlist?: CheckInWaitingRow[];
}

export interface CheckInDay {
  date: string;
  opens_minutes_before: number;
  sessions: CheckInSession[];
}

export interface ScanResult {
  outcome: "checked_in" | "already_checked_in";
  message: string;
  booking_id: string;
  method: CheckInMethod;
  member: { id: string; name: string };
  session: {
    kind: "class" | "pt";
    id: string;
    name: string;
    starts_at: string;
    location: { id: string; name: string } | null;
  };
  /** The package that paid, on the scan that marked them. Optional: a server not yet redeployed does not send it. */
  package?: RosterPackage | null;
}

/**
 * The line under a scan's headline: the session and its time, then the package
 * that paid and when it ends. The Location is named where the studio has more
 * than one, since a code can find a session at another.
 */
export function scanDetail(timezone: string, res: ScanResult, { showLocation }: { showLocation: boolean }): string {
  const session = [
    res.session.name,
    formatTime(timezone, res.session.starts_at),
    showLocation ? res.session.location?.name : null,
  ]
    .filter(Boolean)
    .join(", ");
  if (!res.package) return session;
  const { name, expires_at } = res.package;
  const expires = expires_at ? `, expires ${formatDate(timezone, expires_at, "d MMM yyyy")}` : "";
  return `${session}. ${name}${expires}`;
}

/** A refused scan's headline: by name when the server said whose booking it was. */
export function notMarkedTitle(err: unknown): string {
  const body = err instanceof ApiError ? (err.body as { member?: { name?: unknown } } | null) : null;
  const name = body?.member?.name;
  return typeof name === "string" && name ? `${name} was not marked` : "Not marked attended";
}

export const checkInBase = (audience: CheckInAudience) => `/portal/${audience}/check-in`;

export const sessionKey = (s: Pick<CheckInSession, "kind" | "id">) => `${s.kind}:${s.id}`;

/** What a desk link names: a studio-local day and a session on it. Null is "not given". */
export interface DeskParams {
  date: string | null;
  session: string | null;
}

/**
 * Reads `?date=YYYY-MM-DD&session=class:<id>|pt:<id>`. Anything that is not a
 * real calendar day or a `class:`/`pt:` key is dropped, so a mangled link
 * opens today's desk rather than an error.
 */
export function parseDeskParams(search: string | URLSearchParams): DeskParams {
  const p = typeof search === "string" ? new URLSearchParams(search) : search;
  const rawDate = p.get("date");
  const date =
    rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && new Date(`${rawDate}T00:00:00Z`).toISOString().startsWith(rawDate)
      ? rawDate
      : null;
  const rawSession = p.get("session");
  const session = rawSession && /^(class|pt):[^\s&?#]+$/.test(rawSession) ? rawSession : null;
  return { date, session };
}

/**
 * The desk's own link: no query for today, else the day and the session.
 * `location` is the shell's to read, which switches to it and drops it.
 */
export function deskHref(
  path: string,
  { date, session, location }: Partial<DeskParams> & { location?: string | null },
): string {
  const q = [
    date ? `date=${date}` : "",
    session ? `session=${session}` : "",
    location ? `location=${location}` : "",
  ]
    .filter(Boolean)
    .join("&");
  return q ? `${path}?${q}` : path;
}

export type SessionPhase = "not_open" | "open" | "ongoing" | "ended";

/** Where a session stands against the clock, for its badge. */
export function sessionPhase(s: CheckInSession, now: Date): SessionPhase {
  const t = now.getTime();
  if (t >= new Date(s.ends_at).getTime()) return "ended";
  if (t >= new Date(s.starts_at).getTime()) return "ongoing";
  if (t >= new Date(s.check_in_opens_at).getTime()) return "open";
  return "not_open";
}

/**
 * The session the desk opens on: the one running now, else the next to start,
 * else the last of the day. Two running at once (two rooms) → the one that
 * started most recently, since its members are the ones still arriving.
 */
export function pickActiveSession(sessions: CheckInSession[], now: Date): string | null {
  if (sessions.length === 0) return null;
  const t = now.getTime();
  const start = (s: CheckInSession) => new Date(s.starts_at).getTime();
  const end = (s: CheckInSession) => new Date(s.ends_at).getTime();

  const running = sessions.filter((s) => start(s) <= t && t < end(s));
  if (running.length > 0) {
    return sessionKey(running.reduce((a, b) => (start(b) > start(a) ? b : a)));
  }
  const upcoming = sessions.filter((s) => start(s) > t);
  if (upcoming.length > 0) {
    return sessionKey(upcoming.reduce((a, b) => (start(b) < start(a) ? b : a)));
  }
  return sessionKey(sessions.reduce((a, b) => (start(b) > start(a) ? b : a)));
}

/** The server's sentence for a refusal; `fallback` only when it sent none. */
export function checkInErrorMessage(err: unknown, fallback: string): string {
  const refused = permissionRefusal(err);
  if (refused) return refused;
  if (err instanceof ApiError) {
    const body = err.body as { message?: unknown } | null;
    if (body && typeof body.message === "string" && body.message) return body.message;
    return `${fallback} (HTTP ${err.status}).`;
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    return `${fallback} — the server took too long to answer.`;
  }
  return `${fallback} — check the connection.`;
}

/** How long the same QR, still held in front of the camera, is not a new scan. */
export const RESCAN_QUIET_MS = 3000;

/**
 * Keeps an always-on camera from submitting one member's QR ten times a
 * second. A different token goes straight through; the same one only once it
 * has been out of the camera's sight for `quietMs`.
 */
export function createScanGate(quietMs = RESCAN_QUIET_MS) {
  let last: { token: string; at: number } | null = null;
  return {
    /** True when `token` should be submitted. Seeing it again extends the quiet. */
    admit(token: string, now: number): boolean {
      if (last && last.token === token && now - last.at < quietMs) {
        last = { token, at: now };
        return false;
      }
      last = { token, at: now };
      return true;
    },
    reset() {
      last = null;
    },
  };
}

/**
 * Where the "now" line sits in a day's sessions, sorted by start: after every
 * session that has started, before the first still to come. 0 puts it above
 * the day; `sessions.length` below it.
 */
export function nowLineIndex(sessions: Pick<CheckInSession, "starts_at">[], now: Date): number {
  const t = now.getTime();
  return sessions.filter((s) => new Date(s.starts_at).getTime() <= t).length;
}

/** Whether a roster row answers the desk's search: any part of the name, or the booking code. */
export function rosterRowMatches(row: Pick<CheckInRosterRow, "name" | "code">, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return row.name.toLowerCase().includes(q) || row.code.toLowerCase().includes(q);
}

/** The roster's filter: everyone, who has not attended (a no-show included), or who has. */
export type RosterFilter = "all" | "out" | "in";

export function rosterFilterMatches(row: Pick<CheckInRosterRow, "check_in_state">, filter: RosterFilter): boolean {
  return filter === "all" || (filter === "in") === (row.check_in_state === "attended");
}

/** How many rows each filter holds. `out` and `in` always add up to `all`. */
export function rosterCounts(rows: Pick<CheckInRosterRow, "check_in_state">[]): Record<RosterFilter, number> {
  const attended = rows.filter((r) => r.check_in_state === "attended").length;
  return { all: rows.length, out: rows.length - attended, in: attended };
}

/**
 * Members nobody has decided on a session that has started, for the class
 * list's "2 of 6 not marked". A no-show is a mark; before the start there is
 * nothing to have missed.
 */
export function notMarkedCount(s: Pick<CheckInSession, "starts_at" | "roster">, now: Date): number {
  if (now.getTime() < new Date(s.starts_at).getTime()) return 0;
  return s.roster.filter((r) => r.check_in_state === "pending").length;
}

/** What a roster with members on it says when its search and filter leave none to list. */
export function emptyRosterLine(filter: RosterFilter, query: string): string {
  const q = query.trim();
  if (q) {
    const who = { all: "No one here", out: "No one under Not attended", in: "No one under Attended" }[filter];
    return `${who} matches “${q}”.`;
  }
  return filter === "in" ? "No one is marked attended yet." : "Everyone is marked attended.";
}
