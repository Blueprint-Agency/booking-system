import { formatDate, formatSgd } from "./formatters";

/** What a package on the customer page is read from, as the backend sends it. */
export interface PackageFieldsInput {
  kind: "credit_bundle" | "unlimited" | "trial" | "pt";
  credits_or_sessions_remaining: number | null;
  credits_or_sessions_total: number | null;
  expires_at: string | null;
  dormant: boolean;
  /** Attended or a no-show. Optional: a server not yet redeployed does not send it. */
  used_count?: number;
  purchased_at: string;
  amount_paid_sgd: string;
  list_price_sgd: string;
  promo_code: string | null;
  paid_online: boolean;
  complimentary: boolean;
  unlimited_location: { name: string } | null;
  cross_location_paid_sgd: string | null;
  bound_instructor: { name: string } | null;
}

export interface PackageFields {
  /** "7 of 10 credits", or "Unlimited". */
  left: string;
  validUntil: string;
  /** The date as a sentence of its own, where no heading says what it is. */
  until: string;
  used: string;
  bought: string;
  paid: { amount: string; notes: string[] };
  /** Where an Unlimited Plan covers; null on any other. */
  homeStudio: string | null;
  otherStudios: string | null;
  /** Whose sessions a PT Package holds; null on any other. Stated on an open one too: an absent line would read as one nobody had checked. */
  instructor: string | null;
}

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

/**
 * What qualifies the amount paid. A package with no online payment behind it
 * and not given free (one brought over when the studio moved here) shows what
 * the old system recorded, so no discount is derived from it.
 */
function paidNotes(p: PackageFieldsInput): string[] {
  if (!p.paid_online && !p.complimentary) return ["Offline"];
  const off = Number(p.list_price_sgd) - Number(p.amount_paid_sgd);
  return [
    off !== 0 && `List ${money(p.list_price_sgd)}`,
    off > 0 && `${formatSgd(off, { cents: true })} off`,
    p.promo_code && `Code ${p.promo_code}`,
  ].filter((n): n is string => !!n);
}

function leftText(p: PackageFieldsInput): string {
  const { credits_or_sessions_remaining: remaining, credits_or_sessions_total: total } = p;
  if (remaining === null) return "Unlimited";
  const unit = `${p.kind === "pt" ? "session" : "credit"}${(total ?? remaining) === 1 ? "" : "s"}`;
  return total === null ? `${remaining} ${unit}` : `${remaining} of ${total} ${unit}`;
}

/** One package as the labelled facts of its row and its dialog, dates on the studio's clock. */
export function packageFields(p: PackageFieldsInput, timezone: string): PackageFields {
  const day = (iso: string) => formatDate(timezone, iso, "d MMM yyyy");
  const validUntil = p.expires_at ? day(p.expires_at) : p.dormant ? "Not started" : "No expiry";
  const unlimited = p.kind === "unlimited";
  return {
    left: leftText(p),
    validUntil,
    until: p.expires_at ? `Until ${validUntil}` : validUntil,
    used: p.used_count === undefined ? "–" : String(p.used_count),
    bought: day(p.purchased_at),
    paid: { amount: money(p.amount_paid_sgd), notes: paidNotes(p) },
    homeStudio: unlimited ? (p.unlimited_location?.name ?? "Not set") : null,
    otherStudios: unlimited
      ? p.cross_location_paid_sgd !== null
        ? `Included, Add-On ${money(p.cross_location_paid_sgd)}`
        : "Not included"
      : null,
    instructor: p.kind === "pt" ? (p.bound_instructor?.name ?? "Any instructor") : null,
  };
}

/** One left, or none, on a package they can still use. */
export const runningLow = (p: { credits_or_sessions_remaining: number | null; standing: string }): boolean =>
  (p.standing === "running" || p.standing === "dormant") &&
  p.credits_or_sessions_remaining !== null &&
  p.credits_or_sessions_remaining <= 1;
