/**
 * How a schedule form's one date and two wall-clock times become a session's
 * start and end. Every form that pairs them comes through here.
 *
 * A form has no end date, so an end at or before the start is read as the next
 * day only where that is what staff can have meant:
 *
 *   - at midnight, always: 00:00 is the end of the day picked;
 *   - after midnight, for a session of at most six hours: 22:30 to 00:30.
 *
 * Anything else is a mistyped end (19:00 to 18:00, 19:00 to 08:00) and refused.
 * The backend cannot tell: it takes any end after the start, however long.
 */
import { atLocalTime } from "./local-day";
import { addDays, daysBetween, localClock, localDate } from "./studio-time";

export const END_BEFORE_START = "End time must be after start time.";

const MIDNIGHT = "00:00";
const LONGEST_PAST_MIDNIGHT_MINUTES = 6 * 60;

export interface SessionTimesForm {
  /** The studio's calendar day the session starts on, and its wall-clock times. */
  date: string;
  startTime: string;
  endTime: string;
}

interface StoredTimes {
  starts_at: string;
  ends_at: string;
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** How many days after its start a session with these times ends: 0 or 1, or null for a mistyped end. */
function daysToEnd(startTime: string, endTime: string): number | null {
  if (endTime > startTime) return 0;
  if (endTime === startTime) return null;
  if (endTime === MIDNIGHT) return 1;
  return minutes(endTime) + 24 * 60 - minutes(startTime) <= LONGEST_PAST_MIDNIGHT_MINUTES ? 1 : null;
}

/**
 * The instants a form's times name at the studio, or null where the end does not
 * follow the start (`END_BEFORE_START`).
 *
 * `stored` is the session being edited: left at the times it was read with, it
 * keeps the days it runs over, however long it is, and unmoved it is those very
 * instants (a wall time cannot tell the two passes of an hour that repeats).
 */
export function sessionTimes(
  timezone: string,
  form: SessionTimesForm,
  stored?: StoredTimes,
): { startsAt: Date; endsAt: Date } | null {
  let days = daysToEnd(form.startTime, form.endTime);
  if (
    stored &&
    form.startTime === localClock(timezone, stored.starts_at) &&
    form.endTime === localClock(timezone, stored.ends_at)
  ) {
    const startDay = localDate(timezone, stored.starts_at);
    if (form.date === startDay) return { startsAt: new Date(stored.starts_at), endsAt: new Date(stored.ends_at) };
    days = daysBetween(startDay, localDate(timezone, stored.ends_at));
  }
  if (days === null) return null;
  const startsAt = atLocalTime(timezone, form.date, form.startTime);
  const endsAt = atLocalTime(timezone, days === 0 ? form.date : addDays(form.date, days), form.endTime);
  return endsAt > startsAt ? { startsAt, endsAt } : null;
}

/**
 * What stops a weekly series having these times, or null. Its classes each run
 * within their own day, so midnight is the latest one can end; the backend
 * refuses the rest (`end_time_before_start_time`).
 */
export function seriesTimesProblem(startTime: string, endTime: string): string | null {
  const days = daysToEnd(startTime, endTime);
  if (days === null) return END_BEFORE_START;
  return days === 1 && endTime !== MIDNIGHT ? "A weekly class can end at midnight at the latest." : null;
}
