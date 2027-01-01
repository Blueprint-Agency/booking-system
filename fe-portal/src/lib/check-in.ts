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
import type { AttendanceTable } from "@/lib/attendance-table";
import { formatDate, formatTime } from "@/lib/formatters";
import type { RosterPackage } from "@/lib/roster-package";

/** Which mount of the surface the page talks to. */
export type CheckInAudience = "admin" | "instructor";

export type CheckInMethod = "qr" | "code" | "manual";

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
  attendance: AttendanceTable;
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

/** Whether the address opens the scan panel (`&view=scan`). */
export function isScanView(search: string | URLSearchParams): boolean {
  return (typeof search === "string" ? new URLSearchParams(search) : search).get("view") === "scan";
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

/** Where a session is: its room, and its location where the studio has more than one or no room is set. */
export function sessionPlace(
  s: { room: { name: string } | null; location: { name: string } | null },
  { manyLocations }: { manyLocations: boolean },
): string | null {
  return [s.room?.name, manyLocations || !s.room ? s.location?.name : null].filter(Boolean).join(", ") || null;
}

/**
 * What tells a session from the others when its time and name may not: the
 * teacher while another runs at the same time, and the location on a day that
 * spans more than one. Null when neither is needed.
 */
export function toldApartBy(s: CheckInSession, day: readonly CheckInSession[]): string | null {
  const from = (x: CheckInSession) => new Date(x.starts_at).getTime();
  const to = (x: CheckInSession) => new Date(x.ends_at).getTime();
  // A teacher on both tells neither from the other.
  const sharesItsTime = day.some((o) => o.instructor?.id !== s.instructor?.id && from(o) < to(s) && from(s) < to(o));
  const manyLocations = new Set(day.map((o) => o.location?.id ?? "")).size > 1;
  return (
    [sharesItsTime ? s.instructor?.name : null, manyLocations ? s.location?.name : null].filter(Boolean).join(", ") || null
  );
}
