/**
 * The package and contact an attendance row carries, and the words for them: the
 * table's Payment type, Expiration date and Remaining, and the one line that
 * stands in for the last two where the table is narrow. What needs attention
 * (`ends_soon`, an `expired` standing) is the backend's to decide; this only
 * words it.
 *
 * Pure: no React, no fetch. See roster-package.test.ts.
 */
import type { BookingSource } from "./class-seats";
import { formatDate } from "./formatters";

/** The package that paid for the booking, as it stands now. */
export interface RosterPackage {
  name: string;
  kind: "credit_bundle" | "unlimited" | "pt";
  /** Credits or sessions left; null on an Unlimited Plan, which has no count. */
  remaining: number | null;
  /** Null while the package has not started. */
  expires_at: string | null;
  standing: "running" | "dormant" | "expired" | "used_up" | "ended";
  /** Its purchase was refunded. */
  voided: boolean;
  ends_soon: boolean;
  running_low: boolean;
}

/** How to reach the member. Only an Admin's read carries it. */
export interface RosterContact {
  phone: string | null;
  email: string | null;
}

/** A line's words; `warn` marks what the front desk should bring up. */
export interface RosterLine {
  text: string;
  warn: boolean;
}

/** What paid: the package by name, ClassPass, a 2-on-1 partner's package, or none on record. */
export function paymentType(
  source: BookingSource | undefined,
  p: RosterPackage | null,
  coveredBy?: string | null,
): string {
  if (p) return p.name;
  return source === "classpass" ? "ClassPass" : coveredBy ? `On ${coveredBy}’s package` : "No package recorded";
}

/** Past using with no date to give: refunded, or ended by staff. */
const gone = (p: RosterPackage): string | null => (p.standing === "ended" ? (p.voided ? "Refunded" : "Ended") : null);

const needsRenewing = (p: RosterPackage) => p.ends_soon || p.standing === "expired";

/** When it ends, on the studio's clock. Marked when that is within seven days or has passed. */
export function expirationDate(timezone: string, p: RosterPackage | null): RosterLine {
  if (!p) return { text: "–", warn: false };
  const text = gone(p) ?? (p.expires_at === null ? "Not started" : formatDate(timezone, p.expires_at, "d MMM yyyy"));
  return { text, warn: needsRenewing(p) };
}

/** What is left: a number, "Unlimited", or nothing to say. */
export function remainingText(p: RosterPackage | null): string {
  if (!p || gone(p)) return "–";
  return p.remaining === null ? "Unlimited" : String(p.remaining);
}

/** Both in one line, for a narrow table: "6 left, expires 9 Jun 2027". Null with no package to say it of. */
export function leftAndExpiry(timezone: string, p: RosterPackage | null): { left: string | null; expiry: RosterLine } | null {
  if (!p) return null;
  const end = expirationDate(timezone, p);
  if (gone(p)) return { left: null, expiry: end };
  const left = p.remaining === null ? "Unlimited" : `${p.remaining} left`;
  if (p.expires_at === null) return { left, expiry: { text: "not started", warn: false } };
  return { left, expiry: { ...end, text: `${p.standing === "expired" ? "expired" : "expires"} ${end.text}` } };
}

/** A phone number as a link dials it: digits and a leading plus, no spaces or brackets. */
export const telHref = (phone: string) => `tel:${phone.replace(/[^+\d]/g, "")}`;
