// The ClassPass bookings themselves, on the ClassPass page's Bookings tab:
// upcoming or the last week's, and confirming the New ones (be-portal.md
// §classpass.ts). Shapes mirror be/src/routes/portal/admin/classpass.ts.

import type { Api } from "@/lib/api";
import { addDays, localDate } from "@/lib/studio-time";

export type ClassPassBookingRange = "upcoming" | "past";

export interface ClassPassBooking {
  booking_id: string;
  client: { id: string; name: string; email: string | null };
  class: { id: string; name: string; starts_at: string; ends_at: string; location_name: string | null };
  state: "confirmed" | "cancelled";
  check_in_state: "pending" | "attended" | "no_show" | "n_a";
  seat: "online" | "buffer" | "overbook";
  booked_at: string;
  /** Null while the booking is New: on the roster, but no Admin has confirmed seeing it. */
  confirmed_at: string | null;
  /** The Admin who confirmed it; null when unconfirmed, or confirmed before anyone was recorded. */
  confirmed_by: string | null;
}

export async function listClassPassBookings(api: Api, range: ClassPassBookingRange): Promise<ClassPassBooking[]> {
  const res = await api.get<{ bookings: ClassPassBooking[] }>("/portal/admin/classpass/bookings", { range });
  return res.bookings;
}

export async function confirmClassPassBookings(api: Api, bookingIds: string[]): Promise<number> {
  const res = await api.post<{ confirmed: number }>("/portal/admin/classpass/bookings/confirm", {
    booking_ids: bookingIds,
  });
  return res.confirmed;
}

/**
 * New: still on its class, which hasn't ended, and not yet confirmed. A
 * cancelled one, or one on a class that has ended, needs no confirming.
 */
export function isNew(b: ClassPassBooking, now: number = Date.now()): boolean {
  return b.confirmed_at === null && b.state === "confirmed" && new Date(b.class.ends_at).getTime() > now;
}

/** The status a row shows beside its member, in words. */
export function bookingStatus(b: ClassPassBooking, now: number = Date.now()): { label: string; tone: "accent" | "sage" | "neutral" | "error" } {
  if (b.state === "cancelled") return { label: "Cancelled", tone: "neutral" };
  if (b.check_in_state === "attended") return { label: "Checked in", tone: "sage" };
  if (b.check_in_state === "no_show") return { label: "No-show", tone: "error" };
  if (isNew(b, now)) return { label: "New", tone: "accent" };
  return { label: "Confirmed", tone: "neutral" };
}

/**
 * The rows under a heading per day of the class, on the studio's clock, in the
 * order given: "Today" and "Tomorrow" by name, any other day as its date.
 */
export function groupByDay(
  rows: ClassPassBooking[],
  timezone: string,
  dayLabel: (iso: string) => string,
  now: number = Date.now(),
): { day: string; label: string; rows: ClassPassBooking[] }[] {
  const today = localDate(timezone, now);
  const tomorrow = addDays(today, 1);
  const out: { day: string; label: string; rows: ClassPassBooking[] }[] = [];
  for (const row of rows) {
    const day = localDate(timezone, row.class.starts_at);
    let group = out.find((g) => g.day === day);
    if (!group) {
      const label = day === today ? "Today" : day === tomorrow ? "Tomorrow" : dayLabel(row.class.starts_at);
      group = { day, label, rows: [] };
      out.push(group);
    }
    group.rows.push(row);
  }
  return out;
}
