import { localDate } from "@/lib/studio-time";

/**
 * The day a staff member joined, `YYYY-MM-DD`: what an admin set, else the day
 * they accepted their invitation on the studio's clock. Null for somebody who
 * never accepted one, as staff imported from another system did not.
 */
export function joinedDay(
  timezone: string,
  // `joined_on` is optional: a backend from before it does not send it.
  staff: { joined_on?: string | null; accepted_at: string | null },
): string | null {
  return staff.joined_on ?? (staff.accepted_at ? localDate(timezone, staff.accepted_at) : null);
}
