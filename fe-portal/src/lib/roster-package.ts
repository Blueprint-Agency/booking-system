/**
 * The package and contact an attendance row carries, on the class page's roster
 * and the check-in desk's, and the words for them. What needs attention
 * (`ends_soon`, `running_low`) is the backend's to decide; this only words it.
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

export interface RosterPackageText {
  name: string;
  /** Under the name: what is left and when it ends. Null with no package to say it of. */
  detail: RosterLine | null;
  /** The one line a phone has room for, in place of both: what needs action, if anything does. */
  short: RosterLine;
}

function sentence(...parts: (string | null)[]): string {
  const text = parts.filter(Boolean).join(" · ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "6 credits left", "no sessions left"; null on an Unlimited Plan, which has no count. */
function leftWords(p: RosterPackage): string | null {
  if (p.remaining === null) return null;
  const unit = `${p.kind === "pt" ? "session" : "credit"}${p.remaining === 1 ? "" : "s"}`;
  return `${p.remaining === 0 ? "no" : p.remaining} ${unit} left`;
}

/** When it ends, in full and short; `urgent` when that is what needs action. */
function endWords(timezone: string, p: RosterPackage, now: Date): { text: string; short: string; urgent: boolean } {
  if (p.expires_at === null) return { text: "not started", short: "not started", urgent: false };
  const day = formatDate(timezone, p.expires_at, "d MMM yyyy");
  if (p.standing === "expired") return { text: `expired ${day}`, short: `expired ${day}`, urgent: true };
  if (localDay(timezone, p.expires_at) === localDay(timezone, now)) {
    return { text: "ends today", short: "ends today", urgent: true };
  }
  const short = formatDate(timezone, p.expires_at, "d MMM");
  if (p.ends_soon) return { text: `ends soon, ${day}`, short: `ends ${short}`, urgent: true };
  return { text: `until ${day}`, short: `until ${short}`, urgent: false };
}

/** What a phone says: the most pressing thing, else what is left, else the plan. */
function shortWords(p: RosterPackage, left: string | null, end: ReturnType<typeof endWords>): string {
  if (p.standing === "expired") return sentence(end.short);
  if (p.running_low) return sentence(left);
  if (end.urgent) return sentence(end.short);
  return left ? sentence(left) : p.name;
}

/** What a row says of its package, the dates on the studio's clock. */
export function rosterPackageText(
  timezone: string,
  source: BookingSource | undefined,
  p: RosterPackage | null,
  { coveredBy, now = new Date() }: { coveredBy?: string | null; now?: Date } = {},
): RosterPackageText {
  if (!p) {
    const name =
      source === "classpass" ? "Paid by ClassPass" : coveredBy ? `On ${coveredBy}’s package` : "No package recorded";
    return { name, detail: null, short: { text: name, warn: false } };
  }
  if (p.standing === "ended") {
    const gone = { text: p.voided ? "Refunded" : "Ended", warn: false };
    return { name: p.name, detail: gone, short: gone };
  }
  const left = leftWords(p);
  const end = endWords(timezone, p, now);
  const warn = p.running_low || end.urgent;
  return {
    name: p.name,
    // What is left is noise on a package past using, as "Unlimited" is on a plan about to end.
    detail: {
      text: sentence(p.standing === "expired" ? null : (left ?? (end.urgent ? null : "unlimited")), end.text),
      warn,
    },
    short: { text: shortWords(p, left, end), warn },
  };
}

/** A phone number as a link dials it: digits and a leading plus, no spaces or brackets. */
export const telHref = (phone: string) => `tel:${phone.replace(/[^+\d]/g, "")}`;
