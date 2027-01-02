// ClassPass review (be-portal.md §classpass.ts): the ClassPass emails
// the importer could not place, or kept while it was off, and the three ways
// an Admin closes one.
// Shapes mirror be/src/routes/portal/admin/classpass.ts.

import type { Api } from "@/lib/api";
import type { ClassPassLocationMapping, ClassPassOutcome } from "@/lib/classpass";
import { localClock, localDate } from "@/lib/studio-time";
import type { ApiScheduleEntry } from "@/lib/use-schedule";

export type ClassPassReviewReason =
  | "unparsed"
  | "unmapped_location"
  | "no_class"
  | "ambiguous_class"
  | "class_cancelled"
  | "client_deleted"
  | "already_booked"
  | "import_off"
  | "import_error";

export interface ClassPassReviewItem {
  id: string;
  /** A booking, or a cancellation kept while the import was off. */
  kind: "booking" | "cancellation";
  received_at: string;
  subject: string;
  outcome: ClassPassOutcome;
  reason: ClassPassReviewReason | null;
  reservation_id: string | null;
  class_name: string | null;
  /** As ClassPass wrote it. */
  location_name: string | null;
  /** The studio's Location that ClassPass name is mapped to; null while unmapped. */
  mapped_location: { id: string; name: string } | null;
  starts_at: string | null;
  member_name: string | null;
  member_email: string | null;
  text: string | null;
  html: string | null;
  booking_id: string | null;
  resolved_at: string | null;
  resolved_by_staff_id: string | null;
}

/** Why the importer could not place it, in the page's words. */
export function reviewReasonLabel(reason: ClassPassReviewReason | null): string {
  switch (reason) {
    case "unparsed":
      return "Couldn’t read the email";
    case "unmapped_location":
      return "Location not mapped";
    case "no_class":
      return "No class at that time";
    case "ambiguous_class":
      return "More than one class at that time";
    case "class_cancelled":
      return "Class cancelled";
    case "client_deleted":
      return "Member was removed";
    case "already_booked":
      return "Member already on the class";
    case "import_off":
      return "Arrived while the import was off";
    case "import_error":
      return "Couldn’t be imported";
    default:
      return "For review";
  }
}

/** The one action a review row leads with; the others stay as quiet text buttons. */
export type ReviewPrimary = "map" | "create" | "book" | "dismiss";

/**
 * What a review row tells staff to do, under its reason (`reviewReasonLabel`)
 * and without saying that again, and which action it leads with:
 * map an unmapped location (which imports it), create the class a booking
 * names when there is none at that time, book a booking the importer couldn't
 * place, or dismiss what needs no booking (a repeat, a cancellation, a removed
 * member, an email nothing can be read from).
 */
export function reviewNextStep(item: ClassPassReviewItem): { hint: string; primary: ReviewPrimary } {
  if (item.kind === "cancellation") {
    return { hint: "We couldn’t match it to a booking. Cancel the booking on its class, then dismiss this.", primary: "dismiss" };
  }
  const book: ReviewPrimary = canBook(item) ? "book" : "dismiss";
  switch (item.reason) {
    case "unmapped_location":
      return item.location_name
        ? { hint: `Choose which of your locations “${item.location_name}” is.`, primary: "map" }
        : { hint: "The email named no location. Pick the class they meant.", primary: book };
    case "no_class":
      return canCreateClass(item)
        ? { hint: "Create it, or pick another class.", primary: "create" }
        : { hint: "Pick the class they meant.", primary: book };
    case "ambiguous_class":
      return { hint: "Pick the right one.", primary: book };
    case "class_cancelled":
      return { hint: "Book another, or dismiss.", primary: book };
    case "already_booked":
      return { hint: "Likely a repeat email. Dismiss it.", primary: "dismiss" };
    case "client_deleted":
      return { hint: "They can’t be booked. Dismiss it.", primary: "dismiss" };
    case "import_off":
      return { hint: canBook(item) ? "Pick its class, or dismiss." : "It can’t be booked from here. Dismiss it.", primary: book };
    case "unparsed":
      return { hint: "Check it, then book by hand or dismiss.", primary: book };
    default:
      return { hint: "Book it by hand, or dismiss.", primary: book };
  }
}

/**
 * Whether "Pick class" can be offered, as the backend books it: a
 * booking whose email named the reservation and the member (the picked class
 * gives the time and place), for a member the studio has not removed.
 */
export function canBook(item: ClassPassReviewItem): boolean {
  return (
    item.kind === "booking" &&
    item.reason !== "client_deleted" &&
    Boolean(item.reservation_id && item.member_email && item.member_name)
  );
}

/**
 * Where "Pick class" is offered, when it can be: on the row when that is the
 * advice, else in the row's details. So a row has two actions at most, the
 * advised one and Dismiss.
 */
export function pickClassPlace(item: ClassPassReviewItem): "row" | "details" | null {
  if (!canBook(item)) return null;
  return reviewNextStep(item).primary === "book" ? "row" : "details";
}

/** Whether "Create class" can be offered: a booking whose email gave the class's time. */
export function canCreateClass(item: ClassPassReviewItem): boolean {
  return canBook(item) && Boolean(item.starts_at);
}

/** How long a class created from a review item runs, until staff change it. */
const CREATED_CLASS_MINUTES = 60;

/**
 * The new-class form's address, filled in from a review item: its day and
 * start time on the studio's clock, an hour long (ending at 23:59 rather than
 * past midnight), its mapped Location when there is one, and ClassPass's class
 * name for the form to match to a class type. `from=classpass` sends staff back
 * here once the class is made. Null when the email gave no time.
 */
export function createClassHref(item: ClassPassReviewItem, timezone: string): string | null {
  if (!item.starts_at) return null;
  const start = localClock(timezone, item.starts_at);
  const [h, m] = start.split(":").map(Number);
  const endMinutes = Math.min(h! * 60 + m! + CREATED_CLASS_MINUTES, 23 * 60 + 59);
  const end = `${String(Math.floor(endMinutes / 60)).padStart(2, "0")}:${String(endMinutes % 60).padStart(2, "0")}`;
  const params = new URLSearchParams({ date: localDate(timezone, item.starts_at), start, end });
  if (item.mapped_location) params.set("location", item.mapped_location.id);
  if (item.class_name?.trim()) params.set("class_type", item.class_name.trim());
  params.set("from", "classpass");
  return `/admin/schedule/new/class?${params.toString()}`;
}

/** Where the booking was for: the mapped Location, else ClassPass's name for it; null when the email named none. */
export function reviewLocation(item: ClassPassReviewItem): string | null {
  return item.mapped_location?.name ?? item.location_name;
}

/** What the booking was for, in one line: class, day and time, location. */
export function reviewWhatLine(item: ClassPassReviewItem, formatWhen: (iso: string) => string): string {
  return [
    item.class_name,
    item.starts_at ? formatWhen(item.starts_at) : null,
    reviewLocation(item),
  ]
    .filter(Boolean)
    .join(", ");
}

/** The day around the email's time (or its arrival) to look for classes in. */
export function classSearchWindow(item: ClassPassReviewItem): { from: string; to: string } {
  const at = new Date(item.starts_at ?? item.received_at).getTime();
  const HALF_DAY = 12 * 60 * 60 * 1000;
  return { from: new Date(at - HALF_DAY).toISOString(), to: new Date(at + HALF_DAY).toISOString() };
}

/** The classes an Admin can book into: not cancelled, nearest the email's time first. */
export function classChoices(entries: ApiScheduleEntry[], item: ClassPassReviewItem): ApiScheduleEntry[] {
  const at = new Date(item.starts_at ?? item.received_at).getTime();
  return entries
    .filter((e) => e.kind === "class" && e.event_state !== "cancelled")
    .sort(
      (a, b) =>
        Math.abs(new Date(a.starts_at).getTime() - at) - Math.abs(new Date(b.starts_at).getTime() - at) ||
        a.starts_at.localeCompare(b.starts_at),
    );
}

/**
 * The open items at `locationId`, with the ones no location can be worked out
 * for (they show at every location); every open item with none given.
 */
export async function listClassPassReview(api: Api, locationId?: string): Promise<ClassPassReviewItem[]> {
  const res = await api.get<{ items: ClassPassReviewItem[] }>("/portal/admin/classpass/review", {
    location_id: locationId,
  });
  return res.items;
}

/** A review item an Admin dismissed, which can be restored. */
export interface DismissedClassPassReviewItem extends ClassPassReviewItem {
  /** Who dismissed it; null when their account is gone. */
  dismissed_by: string | null;
  /** The member has cancelled on ClassPass: there is nothing to restore. */
  cancelled_on_classpass: boolean;
}

export interface DismissedClassPassReviewPage {
  items: DismissedClassPassReviewItem[];
  total: number;
  page: number;
  page_size: number;
}

/** One page of the dismissed items, latest first, at the location as the open list is. */
export function listDismissedClassPassReview(
  api: Api,
  opts: { locationId?: string; page: number; pageSize: number },
): Promise<DismissedClassPassReviewPage> {
  return api.get<DismissedClassPassReviewPage>("/portal/admin/classpass/review/dismissed", {
    location_id: opts.locationId,
    page: String(opts.page),
    page_size: String(opts.pageSize),
  });
}

export async function listClassesNear(api: Api, item: ClassPassReviewItem): Promise<ApiScheduleEntry[]> {
  const res = await api.get<{ entries: ApiScheduleEntry[] }>("/portal/admin/schedule", {
    ...classSearchWindow(item),
    type: "class",
  });
  return classChoices(res.entries, item);
}

export function bookClassPassReviewItem(api: Api, id: string, classId: string): Promise<ClassPassReviewItem> {
  return api.post<ClassPassReviewItem>(`/portal/admin/classpass/review/${id}/book`, { class_id: classId });
}

export function dismissClassPassReviewItem(api: Api, id: string): Promise<ClassPassReviewItem> {
  return api.post<ClassPassReviewItem>(`/portal/admin/classpass/review/${id}/dismiss`);
}

/** Opens a dismissed item again; a class that matches it by now is booked at once. */
export function restoreClassPassReviewItem(api: Api, id: string): Promise<ClassPassReviewItem> {
  return api.post<ClassPassReviewItem>(`/portal/admin/classpass/review/${id}/restore`);
}

/** The toast after restoring an item: what became of it. */
export function restoredSummary(item: ClassPassReviewItem): string {
  if (!item.resolved_at) return "Back in Needs review.";
  switch (item.outcome) {
    case "imported":
      return "Restored and booked onto its class.";
    case "waitlisted":
      return "Restored. The class is full, so they’re on its waitlist.";
    default:
      return "This reservation has already been dealt with.";
  }
}

export function mapClassPassReviewLocation(
  api: Api,
  id: string,
  locationId: string,
): Promise<{ mapping: ClassPassLocationMapping; items: ClassPassReviewItem[] }> {
  return api.post(`/portal/admin/classpass/review/${id}/location`, { location_id: locationId });
}

/**
 * The ClassPass location names open review items wait on, each once (as the
 * backend matches them: case and spacing aside), with the oldest item that
 * names it: mapping from that item maps the name for every item.
 */
export function unmappedLocations(items: ClassPassReviewItem[]): { name: string; itemId: string; count: number }[] {
  const byName = new Map<string, { name: string; itemId: string; count: number }>();
  for (const item of items) {
    if (item.reason !== "unmapped_location" || !item.location_name || item.resolved_at) continue;
    const key = item.location_name.trim().replace(/\s+/g, " ").toLowerCase();
    const seen = byName.get(key);
    if (seen) seen.count += 1;
    else byName.set(key, { name: item.location_name.trim(), itemId: item.id, count: 1 });
  }
  return [...byName.values()];
}

/** The toast after mapping a location from a review item. */
export function mappedSummary(items: ClassPassReviewItem[]): string {
  // One closed because the member had cancelled on ClassPass is neither.
  const imported = items.filter((i) => i.outcome === "imported" || i.outcome === "waitlisted").length;
  const open = items.filter((i) => !i.resolved_at).length;
  const booked = imported === 1 ? "1 booking imported" : `${imported} bookings imported`;
  return open === 0 ? `Location mapped. ${booked}.` : `Location mapped. ${booked}, ${open} still for review.`;
}
