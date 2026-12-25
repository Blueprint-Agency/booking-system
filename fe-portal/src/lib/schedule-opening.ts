/**
 * Where the timetable's day and week grids start when they open, and which of
 * today's sessions are still below what is on screen. The grid runs 6am to
 * midnight in a box shorter than that, so opened at its top it hides the
 * evening.
 *
 * Times down the grid are minutes from midnight on the studio's clock; the zone
 * is an argument, never the browser's.
 */
import type { ScheduleEntry } from "./schedule-entry";
import { localDate, minutesIntoDay } from "./studio-time";

type GridSession = Pick<ScheduleEntry, "startsAt" | "endsAt" | "eventState">;

/** How much of the past is kept above the now line. */
const BEFORE_NOW = 60;
/** Room above a session the grid starts at, so its block is not cut off. */
const BEFORE_SESSION = 15;
/** A session counts as on screen once this much of it, or all that fits before midnight, is. */
const SEEN = 15;
const END_OF_DAY = 24 * 60;

/**
 * The time of day the grid should start at, or null to leave it where it is.
 *
 * Showing today: an hour before now, or earlier to take in the start of a
 * session still running, though never so early that now falls below the fold
 * (an all-day workshop would otherwise push it there). Any other range: just
 * before the earliest time of day anything in it starts.
 */
export function openingMinute({
  timezone,
  first,
  last,
  now,
  sessions,
  visibleMinutes,
}: {
  timezone: string;
  /** The days the grid draws, `last` inclusive. */
  first: string;
  last: string;
  now: number;
  sessions: GridSession[];
  /** How much of the day the box shows at once. */
  visibleMinutes: number;
}): number | null {
  const startMinute = (s: GridSession) => minutesIntoDay(timezone, s.startsAt);
  const today = localDate(timezone, now);

  if (first <= today && today <= last) {
    const nowMinute = minutesIntoDay(timezone, now);
    const running = sessions.filter(
      (s) =>
        s.eventState !== "cancelled" &&
        Date.parse(s.startsAt) <= now &&
        now < Date.parse(s.endsAt) &&
        localDate(timezone, s.startsAt) === today,
    );
    const hourBefore = nowMinute - BEFORE_NOW;
    const wanted = Math.min(hourBefore, ...running.map((s) => startMinute(s) - BEFORE_SESSION));
    const keepsNowInView = Math.min(hourBefore, nowMinute - visibleMinutes + BEFORE_NOW);
    return Math.max(0, wanted, keepsNowInView);
  }

  if (sessions.length === 0) return null;
  return Math.max(0, Math.min(...sessions.map(startMinute)) - BEFORE_SESSION);
}

/**
 * Today's sessions yet to start that sit below `bottomMinute`, the last time of
 * day on screen: how many, and the time to start the grid at to see the first.
 * Null when there are none. A cancelled one is not counted.
 */
export function laterToday({
  timezone,
  now,
  sessions,
  bottomMinute,
}: {
  timezone: string;
  now: number;
  sessions: GridSession[];
  bottomMinute: number;
}): { count: number; startAt: number } | null {
  const today = localDate(timezone, now);
  const below = sessions
    .filter(
      (s) =>
        s.eventState !== "cancelled" &&
        Date.parse(s.startsAt) > now &&
        localDate(timezone, s.startsAt) === today,
    )
    .map((s) => minutesIntoDay(timezone, s.startsAt))
    .filter((start) => Math.min(start + SEEN, END_OF_DAY) > bottomMinute);
  if (below.length === 0) return null;
  return { count: below.length, startAt: Math.max(0, Math.min(...below) - BEFORE_SESSION) };
}
