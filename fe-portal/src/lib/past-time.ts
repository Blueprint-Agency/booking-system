// Staff may record a class or session after the fact. The one question asked
// before it is sent, since a past date typed by hand is also how a typo looks.

import { formatDate, formatTime } from "@/lib/formatters";

/**
 * "This class is in the past: Fri 2 Jan, 11:00am. Add it anyway?" The year is
 * named only when it isn't this one: that is the mistype worth showing.
 */
export function pastPrompt(noun: "class" | "session", timezone: string, startsAt: Date, now: Date = new Date()): string {
  const iso = startsAt.toISOString();
  const thisYear = formatDate(timezone, iso, "yyyy") === formatDate(timezone, now.toISOString(), "yyyy");
  const day = formatDate(timezone, iso, thisYear ? "EEE d MMM" : "EEE d MMM yyyy");
  const time = formatTime(timezone, iso).replace(/\s?(AM|PM)/i, (_, m: string) => m.toLowerCase());
  return `This ${noun} is in the past: ${day}, ${time}. Add it anyway?`;
}

/**
 * What to merge into the request: nothing while the session has not ended,
 * `allow_past` once staff say yes, and null when they say no (send nothing).
 */
export function confirmPast(
  noun: "class" | "session",
  timezone: string,
  times: { startsAt: Date; endsAt: Date },
  now: Date = new Date(),
  ask: (message: string) => boolean = (m) => window.confirm(m),
): { allow_past?: true } | null {
  if (times.endsAt.getTime() > now.getTime()) return {};
  return ask(pastPrompt(noun, timezone, times.startsAt, now)) ? { allow_past: true } : null;
}
