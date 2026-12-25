// The ClassPass bookings themselves, on the ClassPass page's Bookings tab:
// upcoming or the last week's, and confirming the New ones (be-portal.md
// §classpass.ts). Shapes mirror be/src/routes/portal/admin/classpass.ts.

import type { Api } from "@/lib/api";
import { staffCancelPath } from "@/lib/staff-cancel";
import { addDays, localDate } from "@/lib/studio-time";

export type ClassPassBookingRange = "upcoming" | "past";

export type ClassPassWaitlistStatus = "waiting" | "expired" | "removed" | "withdrawn";

/**
 * A row of the list: a ClassPass booking on a class's roster (`kind:
 * 'booking'`), or a ClassPass member waiting on a full class's waitlist (`kind:
 * 'waitlist'`). A waitlist row carries the entry's own id and status, and none
 * of a booking's fields: those are null.
 */
export interface ClassPassBooking {
  kind: "booking" | "waitlist";
  /** The waitlist entry's id on a waitlist row. */
  id?: string | null;
  /** Null on a waitlist row. */
  booking_id: string | null;
  client: { id: string; name: string; email: string | null };
  class: { id: string; name: string; starts_at: string; ends_at: string; location_name: string | null };
  state: "confirmed" | "cancelled" | null;
  check_in_state: "pending" | "attended" | "no_show" | "n_a" | null;
  seat: "online" | "buffer" | "overbook" | null;
  booked_at: string | null;
  /** Null while the booking is New: on the roster, but no Admin has confirmed seeing it. */
  confirmed_at: string | null;
  /** The Admin who confirmed it; null when unconfirmed, or confirmed before anyone was recorded. */
  confirmed_by: string | null;
  /** Null on a booking row. */
  waitlist: { status: ClassPassWaitlistStatus; position: number | null } | null;
}

/** A key for the row, unique across bookings and waitlist entries. */
export function rowKey(b: ClassPassBooking): string {
  return b.kind === "waitlist" ? `waitlist-${b.id ?? `${b.class.id}-${b.client.id}`}` : `booking-${b.booking_id}`;
}

/** The ids of the rows Confirm all would confirm: the New bookings. */
export function newBookingIds(rows: ClassPassBooking[], now: number = Date.now()): string[] {
  return rows.filter((b) => isNew(b, now)).flatMap((b) => (b.booking_id ? [b.booking_id] : []));
}

/**
 * Whether a row offers Remove: a live booking (not a waitlist entry, not
 * cancelled) on a class that hasn't ended.
 */
export function canRemove(b: ClassPassBooking, now: number = Date.now()): boolean {
  return (
    b.kind === "booking" &&
    b.booking_id !== null &&
    b.state === "confirmed" &&
    b.check_in_state !== "attended" &&
    new Date(b.class.ends_at).getTime() > now
  );
}

/** The Remove dialog's words. */
export function removeCopy(name: string, className: string): { title: string; body: string; confirm: string } {
  return {
    title: `Remove ${name} from ${className}?`,
    body: "This only removes them here. Cancel the booking in ClassPass too, or they may still turn up.",
    confirm: "Remove",
  };
}

/**
 * Take a ClassPass booking off its class, through the staff cancel the class
 * roster uses. A ClassPass booking spent no credits, so there is none to return
 * or keep: the route takes `return`, which records nothing to give back.
 */
export async function removeClassPassBooking(api: Api, bookingId: string): Promise<void> {
  await api.post(staffCancelPath("admin", bookingId), { credit: "return" });
}

/** The bookings on classes at `locationId`; at every location with none given. */
export async function listClassPassBookings(
  api: Api,
  range: ClassPassBookingRange,
  locationId?: string,
): Promise<ClassPassBooking[]> {
  const res = await api.get<{ bookings: ClassPassBooking[] }>("/portal/admin/classpass/bookings", {
    range,
    location_id: locationId,
  });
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
  return (
    b.kind !== "waitlist" &&
    b.confirmed_at === null &&
    b.state === "confirmed" &&
    new Date(b.class.ends_at).getTime() > now
  );
}

/** What a waitlist row says: still in line, or how its place in line ended. */
export function waitlistStatus(w: NonNullable<ClassPassBooking["waitlist"]>): {
  label: string;
  tone: "warning" | "neutral";
  detail: string | null;
} {
  switch (w.status) {
    case "waiting":
      return { label: "Waitlisted · class full", tone: "warning", detail: w.position ? `#${w.position} in line` : null };
    case "expired":
      return { label: "Didn’t get a seat", tone: "neutral", detail: null };
    case "removed":
      return { label: "Removed from waitlist", tone: "neutral", detail: null };
    case "withdrawn":
      return { label: "Cancelled", tone: "neutral", detail: null };
  }
}

/** The status a row shows beside its member, in words. */
export function bookingStatus(
  b: ClassPassBooking,
  now: number = Date.now(),
): { label: string; tone: "accent" | "sage" | "neutral" | "error" | "warning"; detail?: string | null } {
  if (b.kind === "waitlist") {
    return b.waitlist ? waitlistStatus(b.waitlist) : { label: "Waitlisted · class full", tone: "warning", detail: null };
  }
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
