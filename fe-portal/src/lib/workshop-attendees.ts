// Who is coming to a workshop (be/src/services/workshops/attendees.ts): an
// Admin reads it for any workshop, an Instructor for one they teach. It carries
// no amounts, for either.

import type { Api } from "@/lib/api";

export interface WorkshopAttendee {
  client: { id: string; name: string; photo_url: string | null };
  ticket: string | null;
  payment: "paid" | "free" | "unpaid" | "refunded";
  has_place: boolean;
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

/** The badge on a person's row. */
export function paymentBadge(a: WorkshopAttendee): { label: string; tone: "sage" | "warning" | "neutral" } {
  if (a.payment === "paid") return { label: "Paid", tone: "sage" };
  if (a.payment === "unpaid") return { label: "Unpaid", tone: "warning" };
  if (a.payment === "refunded") return { label: "Refunded", tone: "neutral" };
  return { label: "Free", tone: "neutral" };
}

/** Under the name: the ticket, and why someone listed holds no place. */
export function attendeeLine(a: WorkshopAttendee): string {
  const why = a.has_place ? null : a.payment === "unpaid" ? "no place until paid" : "place cancelled";
  return [a.ticket ?? "Ticket type removed", why].filter(Boolean).join(" · ");
}
