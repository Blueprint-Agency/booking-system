/**
 * The strip under a customer's name: what they have left and how they turn up,
 * in a line each. Counts only what the backend sent as current; which packages
 * those are is its `standing`, never worked out here.
 */

export interface GlancePackage {
  kind: "credit_bundle" | "unlimited" | "trial" | "pt";
  /** Null on a package with no count: it is unlimited. */
  credits_or_sessions_remaining: number | null;
  expires_at: string | null;
  payment_disputed?: boolean;
}

export interface LeftToUse {
  value: string;
  /** The soonest any of it ends, or null when none has a date yet. */
  firstEnds: string | null;
  /** Packages left out because the customer's bank wants the payment back. */
  onHold: number;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** `null` when they hold no current package at all. */
export function leftToUse(packages: readonly GlancePackage[]): LeftToUse | null {
  if (packages.length === 0) return null;
  const usable = packages.filter((p) => !p.payment_disputed);
  const sum = (list: readonly GlancePackage[]) =>
    list.reduce((n, p) => n + (p.credits_or_sessions_remaining ?? 0), 0);
  const counted = usable.filter((p) => p.credits_or_sessions_remaining !== null);
  const pt = counted.filter((p) => p.kind === "pt");
  const credit = counted.filter((p) => p.kind !== "pt");
  const parts = [
    counted.length < usable.length && "Unlimited",
    credit.length > 0 && plural(sum(credit), "credit"),
    pt.length > 0 && plural(sum(pt), "PT session"),
  ].filter(Boolean);
  const ends = usable.flatMap((p) => (p.expires_at ? [p.expires_at] : []));
  return {
    value: parts.join(" · ") || "Nothing usable",
    firstEnds: ends.length > 0 ? ends.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) : null,
    onHold: packages.length - usable.length,
  };
}

/** The attendance line: each part, and whether it is one to notice. */
export function attendanceLine(a: { attended: number; no_shows: number; late_cancels: number }) {
  return {
    value: a.attended > 0 ? `${a.attended} attended` : "No visits yet",
    parts:
      a.no_shows + a.late_cancels === 0
        ? [{ text: "No no-shows or late cancels", warn: false }]
        : [
            { text: plural(a.no_shows, "no-show"), warn: a.no_shows > 0 },
            { text: plural(a.late_cancels, "late cancel"), warn: a.late_cancels > 0 },
          ],
  };
}
