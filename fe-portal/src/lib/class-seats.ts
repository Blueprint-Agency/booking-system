// A class's seats on the portal's session page (spec-waitlist.md §2, §10).
//
// Online seats are the members' to book, and staff take a free one first;
// buffer seats only staff fill, once online is full; attendance capacity is
// the two together, and the waitlist is not a seat. The backend
// counts every number here; this file only words them, and words a refused
// staff booking for whoever made it. Shapes mirror
// be/src/routes/portal/class-seats.ts.

import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError, type Api } from "@/lib/api";
import { NOT_ACCEPTED_COPY } from "@/lib/package-rule";
import { formatDate } from "@/lib/formatters";
import { expiredText } from "@/lib/package-change";
import type { SelectMenuOption } from "@/lib/select-menu";
import { timeClashOf, timeClashRefusal, withClashConfirm } from "@/lib/time-clash";

export type BookingSeat = "online" | "buffer" | "overbook";
export type StaffRole = "admin" | "instructor";

export interface ClassSeats {
  capacity_online: number;
  capacity_buffer: number;
  attendance_capacity: number;
  online_used: number;
  buffer_used: number;
  overbook_used: number;
  attending: number;
}

export interface SeatsSummary {
  /** "Booked": people in seats over attendance capacity. */
  booked: string;
  seats: string;
  /** Null when nobody is overbooked. */
  overbooked: string | null;
}

export function seatsSummary(c: ClassSeats): SeatsSummary {
  return {
    booked: `${c.attending} / ${c.attendance_capacity}`,
    seats: `${c.online_used} / ${c.capacity_online} online · ${c.buffer_used} / ${c.capacity_buffer} buffer`,
    overbooked: c.overbook_used > 0 ? `${c.overbook_used} overbooked` : null,
  };
}

/**
 * How many bookings cancelling the class would end. A no-show stands as it is —
 * their seat still counts as booked, but the cancel neither ends nor returns it.
 */
export function bookingsToCancel(totals: { booked: number; attended: number }): number {
  return totals.booked + totals.attended;
}

/**
 * Whether an Admin's class page offers Cancel class. An ended class was held and
 * stays, except one recorded after it had ended (a mistake to take off), and
 * then only once nobody is on it: `bookings_first` says to cancel them.
 */
export function classCancelOffer(
  cls: { lifecycle: string; ended: boolean; createdAt: string; endsAt: string },
  totals: { booked: number; attended: number; no_show: number },
): "offer" | "bookings_first" | "none" {
  if (cls.lifecycle !== "active") return "none";
  if (!cls.ended) return "offer";
  if (Date.parse(cls.createdAt) <= Date.parse(cls.endsAt)) return "none";
  return totals.booked + totals.attended + totals.no_show > 0 ? "bookings_first" : "offer";
}

/**
 * How a booking reached the studio: `classpass` is a ClassPass booking,
 * which ClassPass paid for — no package, no credits.
 */
export type BookingSource = "direct" | "classpass";

/** The badge a booking's source earns on the roster and the member's profile. Direct carries none. */
export function sourceBadge(source: BookingSource): string | null {
  return source === "classpass" ? "ClassPass" : null;
}

/* ------------------------------ Staff booking ------------------------------ */

/**
 * Whether a roster offers Add member: on a class, for staff who may work its
 * roster (Manage rosters; an admin always may), at any time before, during or
 * after it. Never on a cancelled class, nor on a private session, whose members
 * are managed on its own page.
 */
export function offersAddMember(s: {
  kind: "class" | "pt";
  cancelled: boolean;
  managesRosters: boolean;
}): boolean {
  return s.kind === "class" && !s.cancelled && s.managesRosters;
}

/** Add member's confirmation, naming the seat the booking actually took. */
export function addedMemberLine(name: string, seat: BookingSeat): string {
  if (seat === "overbook") return `${name} was added as an overbooking.`;
  return `${name} was added to ${seat === "online" ? "an online" : "a buffer"} seat.`;
}

export interface StaffBookingResult {
  booking_id: string;
  seat: BookingSeat;
  qr_token: string;
  code: string;
}

/**
 * Book a member onto a class, from its page or the desk: a free online seat, else a
 * buffer seat, as the response's `seat` says. An admin's `overbook` takes a
 * seat past a full room; the instructor route ignores it. `clientPackageId`
 * is staff's pick of the member's packages; null lets the Default payer pay.
 * A member booked elsewhere at an overlapping time is asked about first, and
 * booked anyway on yes (`./time-clash`).
 */
export function staffBookClass(
  api: Api,
  timezone: string,
  role: StaffRole,
  classId: string,
  clientId: string,
  overbook = false,
  clientPackageId: string | null = null,
): Promise<StaffBookingResult> {
  return withClashConfirm("class", timezone, (extra) =>
    api.post<StaffBookingResult>(`/portal/${role}/schedule/classes/${classId}/bookings`, {
      client_id: clientId,
      ...(overbook ? { overbook: true } : {}),
      ...(clientPackageId ? { client_package_id: clientPackageId } : {}),
      ...extra,
    }),
  );
}

/* --------------------------- The member's packages -------------------------- */

export type PackageRefusal =
  | "not_accepted"
  | "package_refund_in_progress"
  | "package_payment_disputed"
  | "location_not_covered"
  | "plan_expires_before_class"
  | "insufficient_credits";

/** One of the member's class packages read against the class. */
export interface StaffMemberPackage {
  id: string;
  name: string;
  kind: "credit_bundle" | "unlimited" | "trial" | "pt";
  running: boolean;
  /** Credits left; null on an Unlimited Plan. */
  remaining: number | null;
  expires_at: string | null;
  /** Dormant only: the end date picking it would stamp. */
  activation_end_if_picked: string | null;
  location: { id: string; name: string } | null;
  eligible: boolean;
  reason: PackageRefusal | null;
}

export interface StaffMemberPackages {
  /** The package that pays when staff leave the choice alone. */
  default_client_package_id: string | null;
  /** In default order, Ineligible ones included. */
  packages: StaffMemberPackage[];
}

/** The member's class packages for this class, each Eligible or with its reason. */
export function memberPackagesForClass(
  api: Api,
  role: StaffRole,
  classId: string,
  clientId: string,
): Promise<StaffMemberPackages> {
  return api.get<StaffMemberPackages>(`/portal/${role}/schedule/classes/${classId}/packages`, {
    client_id: clientId,
  });
}

export interface PackageOption {
  id: string;
  label: string;
  /** Ineligible: shown, greyed, not choosable. */
  disabled: boolean;
  /** Why it can't pay, when a Dormant one would run until, or when it expired; null otherwise. */
  note: string | null;
  /** It can pay though it has expired since the class: the list says so too. */
  expired?: boolean;
}

export interface PackagePick {
  options: PackageOption[];
  defaultId: string;
}

/** The "Pay with" dropdown: a package that cannot pay stays in it, greyed over its reason. */
export const payingPackageOptions = (packages: readonly PackageOption[]): SelectMenuOption[] =>
  packages.map((p) => ({
    value: p.id,
    label: p.label,
    disabled: p.disabled,
    detail: ((p.disabled || p.expired) && p.note) || undefined,
  }));

/** Why a greyed package can't pay, under its name in the select. */
const REFUSAL_NOTE: Record<PackageRefusal, (p: StaffMemberPackage) => string> = {
  not_accepted: () => "Not accepted for this class",
  package_refund_in_progress: () => "Being refunded",
  package_payment_disputed: () => "Payment disputed",
  location_not_covered: (p) => (p.location ? `Covers ${p.location.name} only` : "Doesn't cover this Location"),
  plan_expires_before_class: () => "Ends before this class",
  insufficient_credits: () => "Not enough credits",
};

function refusalNote(p: StaffMemberPackage): string {
  // `?.`: a backend newer than this tab can send a reason it has no words for.
  return (p.reason && REFUSAL_NOTE[p.reason]?.(p)) || "Can't pay for this class";
}

function optionLabel(p: StaffMemberPackage): string {
  if (p.remaining === null) return `${p.name} · Unlimited`;
  return `${p.name} · ${p.remaining} ${p.remaining === 1 ? "credit" : "credits"} left`;
}

/**
 * Whether staff choose which package pays, as the member would on their Book
 * sheet: only when more than one can. With one or none there is nothing to
 * choose, and the booking goes straight through — the Default payer pays, or
 * the server says why nothing can. Ineligible packages stay in the list,
 * greyed with their reason, so staff can tell the member why.
 */
export function packagePick(res: StaffMemberPackages, timezone: string, now: Date = new Date()): PackagePick | null {
  const eligible = res.packages.filter((p) => p.eligible);
  if (eligible.length < 2) return null;
  return {
    defaultId: res.default_client_package_id ?? eligible[0]!.id,
    options: res.packages.map((p) => {
      const expired = p.eligible ? expiredText(timezone, p, now) : null;
      return {
        id: p.id,
        label: optionLabel(p),
        disabled: !p.eligible,
        note: !p.eligible
          ? refusalNote(p)
          : p.activation_end_if_picked
            ? `Starts today, runs until ${formatDate(timezone, p.activation_end_if_picked, "d MMM yyyy")}`
            : expired,
        expired: expired !== null,
      };
    }),
  };
}

export interface MemberMatch {
  id: string;
  name: string;
  email: string;
}

/**
 * The one line a member search draws under its box when it has no rows: that it
 * is searching, that the search failed, or that no members match. A failed
 * search is never "No members match." — the member may well exist.
 */
export function memberSearchNotice(s: {
  searchable: boolean;
  searching: boolean;
  failed: boolean;
  shown: number;
}): "searching" | "failed" | "none" | null {
  if (!s.searchable) return null;
  if (s.failed && !s.searching) return "failed";
  if (s.shown > 0) return null;
  return s.searching ? "searching" : "none";
}

/**
 * Members matching `q`, to seat on a private session. Each role searches through
 * its own surface. A class's Add member has its own search (`./member-search`).
 */
export async function searchMembers(api: Api, role: StaffRole, q: string): Promise<MemberMatch[]> {
  if (role === "admin") {
    const res = await api.get<{ clients: MemberMatch[] }>("/portal/admin/clients", {
      q,
      filter: "active",
      sort: "name",
      page: 1,
      page_size: 10,
    });
    return res.clients.map((c) => ({ id: c.id, name: c.name, email: c.email }));
  }
  const res = await api.get<{ clients: MemberMatch[] }>("/portal/instructor/clients", { q });
  return res.clients;
}

export type StaffBookingRefusal =
  | { kind: "full"; message: string; canOverbook: boolean }
  | { kind: "error"; message: string };

const REFUSAL_COPY: Record<string, string> = {
  insufficient_credits: "This member has no package that can pay for this class.",
  location_not_covered: "This member's plan doesn't cover this studio.",
  plan_expires_before_class: "This member's plan ends before the class.",
  // The class's Package rule accepts none of the member's packages.
  not_accepted: NOT_ACCEPTED_COPY,
  package_refund_in_progress: "This member's package is being refunded, so it can't be used.",
  package_payment_disputed: "This member's bank is disputing the payment for this package, so it can't be used until that's settled.",
  already_booked: "This member is already booked on this class.",
  already_no_show: "This member is on the roster as a no-show. Undo the no-show instead of adding them again.",
  class_already_started: "This class has already started.",
  class_not_found: "This class is no longer running.",
  client_not_found: "That member can't be found.",
  client_package_not_found: "That package can no longer pay for this class.",
  not_your_session: "This class is not one you are teaching.",
  classpass_reservation_taken: "This ClassPass booking is already on a class.",
};

/** For a code the server usually words itself, when it sent no sentence. */
const REFUSAL_FALLBACK: Record<string, string> = {
  client_blocked: "This member is blocked. Unblock them first.",
};

/**
 * Why staff's booking or join was refused: our words for the code, else the
 * server's own sentence, or undefined when neither says.
 */
export function refusalReason(err: ApiError): string | undefined {
  const body = err.body as { error?: string; message?: unknown } | null;
  const known = staffRefusalCopy(body?.error);
  if (known) return known;
  if (typeof body?.message === "string" && body.message) return body.message;
  return body?.error ? REFUSAL_FALLBACK[body.error] : undefined;
}

/** Staff copy for a refusal booking and the waitlist share, or undefined for a code it doesn't know. */
export function staffRefusalCopy(code: string | undefined): string | undefined {
  return code ? REFUSAL_COPY[code] : undefined;
}

/**
 * What to tell staff when a booking is refused. A full class is a question, not
 * an error: an admin may overbook, an instructor may not. Offering the waitlist
 * as well is `staffBookingPrompt` in `./class-waitlist`.
 *
 * `started`: the class is running or over, so there is no waitlist to fall back
 * on, and a package that has expired since may pay, but not one that had ended by then.
 */
export function staffBookingRefusal(
  err: unknown,
  role: StaffRole,
  timezone: string,
  { started = false }: { started?: boolean } = {},
): StaffBookingRefusal {
  if (!(err instanceof ApiError)) return { kind: "error", message: "Network error" };
  const refused = permissionRefusal(err);
  if (refused) return { kind: "error", message: refused };
  // Staff were warned of the clash and chose not to book anyway.
  const clash = timeClashOf(err);
  if (clash) return { kind: "error", message: timeClashRefusal(clash, timezone) };
  const code = (err.body as { error?: string } | null)?.error;
  if (code === "class_full") {
    return role === "admin"
      ? { kind: "full", message: "No seats left. Overbook?", canOverbook: true }
      : {
          kind: "full",
          message: started ? "No seats left. Ask an admin to overbook them in." : "No seats left.",
          canOverbook: false,
        };
  }
  if (started && code === "insufficient_credits") {
    return {
      kind: "error",
      message: "This member has no package that can pay for this class. One that had expired before the class can't be used.",
    };
  }
  return { kind: "error", message: refusalReason(err) ?? `Couldn't add the member (HTTP ${err.status}).` };
}
