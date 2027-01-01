/**
 * The package and contact an attendance row carries, on the class page's roster
 * and the check-in desk's, and the words for them. What needs attention
 * (`ends_soon`, `running_low`) is the backend's to decide; this only words it.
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

/** One cell's words; `warn` marks what the front desk should bring up. */
export interface RosterCell {
  text: string;
  warn: boolean;
}

export interface RosterPackageCells {
  name: string;
  remaining: RosterCell | null;
  expiry: RosterCell | null;
}

function remainingCell(p: RosterPackage): RosterCell | null {
  if (p.standing === "ended") return null;
  if (p.remaining === null) return { text: "Unlimited classes", warn: false };
  const unit = `${p.kind === "pt" ? "session" : "credit"}${p.remaining === 1 ? "" : "s"}`;
  return { text: `${p.remaining === 0 ? "No" : p.remaining} ${unit} left`, warn: p.running_low };
}

function expiryCell(timezone: string, p: RosterPackage): RosterCell {
  if (p.standing === "ended") return { text: p.voided ? "Refunded" : "Ended", warn: false };
  if (p.expires_at === null) return { text: "Not started", warn: false };
  const day = formatDate(timezone, p.expires_at, "d MMM yyyy");
  if (p.standing === "expired") return { text: `Expired ${day}`, warn: true };
  if (p.ends_soon) return { text: `Ends soon, ${day}`, warn: true };
  return { text: `Valid until ${day}`, warn: false };
}

/** What a row says of its package, the dates on the studio's clock. */
export function rosterPackageCells(
  timezone: string,
  source: BookingSource | undefined,
  p: RosterPackage | null,
  coveredBy?: string | null,
): RosterPackageCells {
  if (p) return { name: p.name, remaining: remainingCell(p), expiry: expiryCell(timezone, p) };
  const name =
    source === "classpass" ? "Paid by ClassPass" : coveredBy ? `On ${coveredBy}’s package` : "No package recorded";
  return { name, remaining: null, expiry: null };
}

/** A phone number as a link dials it: digits and a leading plus, no spaces or brackets. */
export const telHref = (phone: string) => `tel:${phone.replace(/[^+\d]/g, "")}`;
