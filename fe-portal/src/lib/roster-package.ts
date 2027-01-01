/**
 * The package and contact an attendance row carries, and the words for them: the
 * list's Package, Expires and Left, and the one line that stands in for all
 * three on a phone. What needs attention
 * (`ends_soon`, an `expired` standing) is the backend's to decide; this only
 * words it.
 *
 * Pure: no React, no fetch. See roster-package.test.ts.
 */
import type { BookingSource } from "./class-seats";
import { formatDate } from "./formatters";
import { localDay } from "./local-day";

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

/**
 * When it ends, on the studio's clock: "24 Jan", with the year when it is not
 * this one. Marked when that is within seven days or has passed.
 */
export function expirationDate(timezone: string, p: RosterPackage | null, now: Date = new Date()): RosterLine {
  if (!p) return { text: "–", warn: false };
  const day = (iso: string) => {
    const thisYear = localDay(timezone, iso).slice(0, 4) === localDay(timezone, now).slice(0, 4);
    return formatDate(timezone, iso, thisYear ? "d MMM" : "d MMM yyyy");
  };
  const text = gone(p) ?? (p.expires_at === null ? "Not started" : day(p.expires_at));
  return { text, warn: needsRenewing(p) };
}

/** What is left: a number, "Unlimited", or nothing to say. */
export function remainingText(p: RosterPackage | null): string {
  if (!p || gone(p)) return "–";
  return p.remaining === null ? "Unlimited" : String(p.remaining);
}

/**
 * The one line under a client's name on a phone: "20 Group Classes, 6 left", or,
 * marked, when the package ends if that is soon or has passed.
 */
export function packageLine(
  timezone: string,
  row: { source: BookingSource; package: RosterPackage | null; covered_by: string | null },
  now: Date = new Date(),
): RosterLine {
  const p = row.package;
  const end = expirationDate(timezone, p, now);
  if (p && end.warn) return { text: `${p.standing === "expired" ? "Expired" : "Expires"} ${end.text}`, warn: true };
  const left = p && (gone(p)?.toLowerCase() ?? (p.remaining === null ? null : `${p.remaining} left`));
  return { text: [paymentType(row.source, p, row.covered_by), left].filter(Boolean).join(", "), warn: false };
}

/** A phone number as a link dials it: digits and a leading plus, no spaces or brackets. */
export const telHref = (phone: string) => `tel:${phone.replace(/[^+\d]/g, "")}`;
