/**
 * How the workshop form's wall-clock fields meet the instants the API stores,
 * and back. Every date and time typed into the form (a day's date and its two
 * times, a tier's early-bird cutoff) is a wall time at the studio, whatever zone
 * the browser is in, and every stored instant is shown the same way. The zone
 * is an argument (`useStudioZone()`); nothing here reads the browser's.
 */
import type { WorkshopDay } from "@/types";
import { atLocalTime } from "./local-day";
import { sessionTimes } from "./session-times";
import { daysBetween, localClock, localDate } from "./studio-time";

export type WorkshopMode = "range" | "individual";

/** The editor's Pricing tiers section, as a link's `#…`. */
export const PRICING_ANCHOR = "pricing";

/** One consecutive run of days is a Date range; anything with a gap is Individual dates. */
export function inferMode(days: WorkshopDay[]): WorkshopMode {
  if (days.length <= 1) return "range";
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 1; i < sorted.length; i++) {
    if (daysBetween(sorted[i - 1]!.date, sorted[i]!.date) !== 1) return "individual";
  }
  return "range";
}

/**
 * A form day's date and times as the instants the API takes. A saved day left at
 * the times it was read with goes back as those very instants: re-derived, one
 * in an hour the clocks repeat could come back an hour off, and a day that has
 * started may not move at all.
 */
export function dayToApi(timezone: string, d: Pick<WorkshopDay, "date" | "startTime" | "endTime" | "stored">) {
  if (d.stored) {
    const { startsAt, endsAt } = d.stored;
    const read = dayFromApi(timezone, startsAt, endsAt);
    if (read.date === d.date && read.startTime === d.startTime && read.endTime === d.endTime) {
      return { starts_at: startsAt, ends_at: endsAt };
    }
  }
  // The editor has refused times with no reading already (`dayTimesOk`).
  const times = dayTimes(timezone, d) ?? {
    startsAt: atLocalTime(timezone, d.date, d.startTime),
    endsAt: atLocalTime(timezone, d.date, d.endTime),
  };
  return { starts_at: times.startsAt.toISOString(), ends_at: times.endsAt.toISOString() };
}

const dayTimes = (timezone: string, d: Pick<WorkshopDay, "date" | "startTime" | "endTime" | "stored">) =>
  sessionTimes(timezone, d, d.stored && { starts_at: d.stored.startsAt, ends_at: d.stored.endsAt });

/** Whether a form day's end can follow its start; true while a time is still blank. */
export function dayTimesOk(timezone: string, d: Pick<WorkshopDay, "date" | "startTime" | "endTime" | "stored">): boolean {
  return !d.date || !d.startTime || !d.endTime || dayTimes(timezone, d) !== null;
}

/** A stored day's instants as the form's date and times, on the studio's clock. */
export function dayFromApi(timezone: string, startsAt: string, endsAt: string) {
  return {
    date: localDate(timezone, startsAt),
    startTime: localClock(timezone, startsAt),
    endTime: localClock(timezone, endsAt),
  };
}

/** A saved day that has started: the backend refuses to move it (`workshop_day_started`). */
export function dayStarted(d: Pick<WorkshopDay, "stored">, now: Date = new Date()): boolean {
  return !!d.stored && new Date(d.stored.startsAt) <= now;
}

/** Every saved day is over: the backend refuses to cancel the workshop (`workshop_ended`). */
export function workshopEnded(days: Pick<WorkshopDay, "stored">[], now: Date = new Date()): boolean {
  return days.length > 0 && days.every((d) => !!d.stored && new Date(d.stored.endsAt) < now);
}

/** The value a `datetime-local` input holds for a stored cutoff: the studio's wall time, `YYYY-MM-DDTHH:mm`. */
export function cutoffInputValue(timezone: string, iso: string | null): string {
  return iso ? `${localDate(timezone, iso)}T${localClock(timezone, iso)}` : "";
}

/** The instant for what was typed into a `datetime-local` input, read as a wall time at the studio; null when blank or not a time. */
export function cutoffFromInput(timezone: string, value: string): string | null {
  const [day, time] = value.split("T");
  if (!day || !time) return null;
  const at = atLocalTime(timezone, day, time.slice(0, 5));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}
