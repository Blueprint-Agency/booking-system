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
  /** Under the name: where it covers, or whose sessions they are. */
  about: string | null;
  /** `unit` is null when there is no count to put it to: it is unlimited. */
  left: { value: string; total: string | null; unit: string | null };
  validUntil: string;
  used: string;
  bought: string;
  paid: { amount: string; notes: string[] };
}

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

function aboutLine(p: PackageFieldsInput): string | null {
  // Stated on every PT Package, open ones included: an absent line would read
  // as one nobody had checked.
  if (p.kind === "pt") {
    return p.bound_instructor ? `Sessions with ${p.bound_instructor.name}` : "Open to any instructor";
  }
  const parts = [
    p.unlimited_location?.name,
    p.cross_location_paid_sgd !== null && `Both studios (Add-On ${money(p.cross_location_paid_sgd)})`,
  ].filter(Boolean);
  return parts.join(" · ") || null;
}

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

/** One package as the labelled fields of its row, dates on the studio's clock. */
export function packageFields(p: PackageFieldsInput, timezone: string): PackageFields {
  const day = (iso: string) => formatDate(timezone, iso, "d MMM yyyy");
  const remaining = p.credits_or_sessions_remaining;
  const total = p.credits_or_sessions_total;
  return {
    about: aboutLine(p),
    left:
      remaining === null
        ? { value: "Unlimited", total: null, unit: null }
        : {
            value: String(remaining),
            total: total === null ? null : String(total),
            unit: `${p.kind === "pt" ? "session" : "credit"}${(total ?? remaining) === 1 ? "" : "s"}`,
          },
    validUntil: p.expires_at ? day(p.expires_at) : p.dormant ? "Not started" : "No expiry",
    used: p.used_count === undefined ? "—" : String(p.used_count),
    bought: day(p.purchased_at),
    paid: { amount: money(p.amount_paid_sgd), notes: paidNotes(p) },
  };
}
