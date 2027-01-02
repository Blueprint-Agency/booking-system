/**
 * Add member's search: members matching a term, each read against the class
 * they would be added to, and the words for their rows.
 *
 * The server finds the matches, orders them, and says what would pay or why
 * nothing can (`be/src/services/bookings/class-members.ts`). This words that,
 * and finds the same letters again to mark them, comparing as the server's
 * ILIKE does: case ignored, accents not.
 *
 * Pure but for the one read. See member-search.test.ts.
 */
import type { Api } from "./api";
import type { PackageRefusal, StaffMemberPackage, StaffRole } from "./class-seats";
import { formatDate } from "./formatters";
import { expiredText } from "./package-change";
import type { RosterLine } from "./roster-package";

/** Why nothing the member holds can pay, or that they hold nothing. */
export type CannotPay = PackageRefusal | "no_package" | "no_package_for_class";

/** One member found. Never an email: a match on it is `matched_by`. */
export interface ClassMemberMatch {
  id: string;
  name: string;
  photo_url: string | null;
  /** An Admin's search only. */
  phone?: string;
  matched_by: "name" | "phone" | "email";
  /** What they already hold on the class. */
  on_class: "booked" | "no_show" | null;
  /** What pays when nobody picks; null when nothing can. */
  package: StaffMemberPackage | null;
  /** How many could pay, `package` included. */
  eligible_packages: number;
  reason: CannotPay | null;
}

export interface ClassMemberSearch {
  /** The likeliest first. */
  members: ClassMemberMatch[];
  /** Others match too, past the ones listed. */
  more: boolean;
}

export function searchMembersForClass(
  api: Api,
  role: StaffRole,
  classId: string,
  q: string,
): Promise<ClassMemberSearch> {
  return api.get<ClassMemberSearch>(`/portal/${role}/schedule/classes/${classId}/members`, { q });
}

/* -------------------------------- The marks -------------------------------- */

/** Where the matching letters are: `[start, end)`. */
export type MatchRange = [start: number, end: number];

/** `term` in `text`: where a word starts with it if one does, else the first place it falls. */
export function matchRange(text: string, term: string): MatchRange | null {
  const t = term.trim();
  if (!t) return null;
  // A case-insensitive pattern rather than lower-casing both, which can change
  // a text's length. No lookbehind: a desk's older iPad can't parse one.
  const literal = t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const word = new RegExp(`(^|[\\s\\-'’./(])(${literal})`, "iu").exec(text);
  if (word) {
    const start = word.index + word[1].length;
    return [start, start + word[2].length];
  }
  const anywhere = new RegExp(literal, "iu").exec(text);
  return anywhere && [anywhere.index, anywhere.index + anywhere[0].length];
}

/**
 * The number typed, in a phone as it was saved: compared by digits, so spaces,
 * brackets, and a country code or leading 0 that only one side has, say nothing
 * (`be/src/services/clients/phone.ts`).
 */
export function phoneMatchRange(phone: string, term: string): MatchRange | null {
  const t = term.trim();
  const typed = t.replace(/\D/g, "");
  if (!typed || !/^[+\d\s().-]+$/.test(t)) return matchRange(phone, t);
  const at = [...phone.matchAll(/\d/g)].map((m) => m.index);
  const stored = phone.replace(/\D/g, "");
  const range = (from: number, length: number): MatchRange => [at[from], at[from + length - 1] + 1];

  const whole = stored.indexOf(typed);
  if (whole >= 0) return range(whole, typed.length);
  if (typed.length < 7) return null;
  const national = typed.replace(/^0+/, "");
  const part = national.length >= 7 ? stored.indexOf(national) : -1;
  if (part >= 0) return range(part, national.length);
  const local = stored.replace(/^0+/, "");
  return local.length >= 7 && typed.endsWith(local) ? range(stored.length - local.length, local.length) : null;
}

/* --------------------------------- The row --------------------------------- */

const CANNOT_PAY: Record<CannotPay, string> = {
  no_package: "No package",
  no_package_for_class: "No package for this class",
  not_accepted: "Package not accepted",
  package_refund_in_progress: "Being refunded",
  package_payment_disputed: "Payment disputed",
  location_not_covered: "Doesn't cover this location",
  plan_expires_before_class: "Ends before this class",
  insufficient_credits: "Not enough credits",
};

/** "10 Class Pack · 6 credits left", that it has expired since the class, and how many others could pay. */
function payerWords(p: StaffMemberPackage, eligible: number, timezone: string, now: Date): string {
  const expired = expiredText(timezone, p, now);
  const left =
    p.remaining !== null
      ? `${p.remaining} ${p.remaining === 1 ? "credit" : "credits"} left`
      : p.expires_at && !expired
        ? `until ${formatDate(timezone, p.expires_at, "d MMM yyyy")}`
        : null;
  return [
    p.name,
    left,
    expired,
    p.running ? null : "not started, adding starts it today",
    eligible > 1 ? `+${eligible - 1} more` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export type MemberRowAction =
  /** They can be added. */
  | { kind: "add" }
  /** On the class already; a no-show is undone, not added again. */
  | { kind: "on_class"; label: "Booked" | "No-show" }
  /** Nothing can pay, which `line` says: an Add would only be refused. */
  | { kind: "none" };

export interface MemberRow {
  action: MemberRowAction;
  /** What would pay, or why nothing can. Null on a member already on the class. */
  line: RosterLine | null;
  /** Said when the match is on something the row does not show. */
  matchedBy: "Matched by email" | "Matched by phone number" | null;
}

export function memberRow(m: ClassMemberMatch, timezone: string, now: Date = new Date()): MemberRow {
  const matchedBy =
    m.matched_by === "email"
      ? "Matched by email"
      : m.matched_by === "phone" && m.phone === undefined
        ? "Matched by phone number"
        : null;
  if (m.on_class) {
    const label = m.on_class === "no_show" ? "No-show" : "Booked";
    return { action: { kind: "on_class", label }, line: null, matchedBy };
  }
  if (m.package) {
    return {
      action: { kind: "add" },
      line: { text: payerWords(m.package, m.eligible_packages, timezone, now), warn: false },
      matchedBy,
    };
  }
  // `??`: a backend newer than this tab can send a reason it has no words for.
  const text = (m.reason && CANNOT_PAY[m.reason]) ?? "Nothing they hold can pay";
  return { action: { kind: "none" }, line: { text, warn: true }, matchedBy };
}

/** What a search that found someone is announced as. When others match too, it is shown as well. */
export function memberCountLine(shown: number, more: boolean): string {
  if (more) return `Showing the first ${shown}. Keep typing to narrow it down.`;
  return `${shown} ${shown === 1 ? "member" : "members"} found.`;
}
