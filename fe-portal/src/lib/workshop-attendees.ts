// Who is coming to a workshop (be/src/services/workshops/attendees.ts): an
// Admin reads it for any workshop, an Instructor for one they teach. It carries
// no amounts, for either.

import type { Api } from "@/lib/api";
import { formatDate } from "./formatters";

export interface WorkshopAttendee {
  client: { id: string; name: string; photo_url: string | null };
  ticket: string | null;
  payment: "paid" | "free" | "unpaid" | "refunded";
  has_place: boolean;
  /** Null where an import found no sale; missing from a backend older than this page. */
  purchased_at?: string | null;
}

export interface WorkshopAttendees {
  id: string;
  name: string;
  lifecycle: "active" | "cancelled";
  location: string | null;
  days: { starts_at: string; ends_at: string; room: string | null }[];
  attending: number;
  attendees: WorkshopAttendee[];
}

export const fetchWorkshopAttendees = (api: Api, role: "admin" | "instructor", id: string): Promise<WorkshopAttendees> =>
  api.get(role === "admin" ? `/portal/admin/workshops/${id}/attendees` : `/portal/instructor/sessions/workshop/${id}/roster`);

/** Whether the list has more than one ticket on it, and so has to say whose is which. */
export function ticketsDiffer(attendees: readonly WorkshopAttendee[]): boolean {
  return new Set(attendees.map((a) => a.ticket)).size > 1;
}

/** Under the name: the ticket, where they differ, and why someone listed holds no place. Empty when there is neither to say. */
export function attendeeLine(a: WorkshopAttendee, showTicket: boolean): string {
  const ticket = showTicket && (a.ticket ?? "Ticket type removed");
  const why = !a.has_place && (a.payment === "unpaid" ? "no place until paid" : "place cancelled");
  return [ticket, why].filter(Boolean).join(", ");
}

/** "9 May 2026", on the studio's clock. */
export function purchasedOn(timezone: string, a: WorkshopAttendee): string {
  return a.purchased_at ? formatDate(timezone, a.purchased_at, "d MMM yyyy") : "–";
}
