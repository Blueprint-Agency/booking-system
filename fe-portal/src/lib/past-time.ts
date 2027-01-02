// Staff may record a class or session after the fact. The one question asked
// before it is sent, since a past date typed by hand is also how a typo looks.

import { askToGoOn } from "@/lib/confirm-store";
import { formatDate, formatTime } from "@/lib/formatters";

/**
 * "This class is in the past: Fri 2 Jan, 11:00am. Add it anyway?" The year is
 * named only when it isn't this one: that is the mistype worth showing.
 */
export function pastPrompt(noun: "class" | "session", timezone: string, startsAt: Date, now: Date = new Date()): string {
  const iso = startsAt.toISOString();
  const thisYear = formatDate(timezone, iso, "yyyy") === formatDate(timezone, now.toISOString(), "yyyy");
  const day = formatDate(timezone, iso, thisYear ? "EEE d MMM" : "EEE d MMM yyyy");
  const time = formatTime(timezone, iso);
  return `This ${noun} is in the past: ${day}, ${time}. Add it anyway?`;
}

/**
 * What to merge into the request: nothing while it is not yet past,
 * `allow_past` once staff say yes, and null when they say no (send nothing).
 * It is past once its end has gone, or, given no end, once its start has: a
 * private session is asked about from its start.
 *
 * The caller holds its button busy while this waits for the answer.
 */
export async function confirmPast(
  noun: "class" | "session",
  timezone: string,
  times: { startsAt: Date; endsAt?: Date },
  now: Date = new Date(),
  ask: (message: string) => boolean | Promise<boolean> = askToGoOn(),
): Promise<{ allow_past?: true } | null> {
  if ((times.endsAt ?? times.startsAt).getTime() > now.getTime()) return {};
  return (await ask(pastPrompt(noun, timezone, times.startsAt, now))) ? { allow_past: true } : null;
}
