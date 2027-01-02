import { refundActionLabel, type RefundProgress } from "./refund-copy";

export type PackageAction =
  | "credits"
  | "expiry"
  | "cross_location"
  | "home_location"
  | "bound_instructor"
  | "refund"
  | "remove";

export interface PackageMenuInput {
  kind: "credit_bundle" | "unlimited" | "trial" | "pt";
  cross_location_paid_sgd: string | null;
  refundable: boolean;
  refund_progress: RefundProgress;
  complimentary: boolean;
  /** Paid for before the studio came to the platform; absent from a server not yet redeployed. */
  paid_elsewhere?: boolean;
  /** The sale behind it; null on a free package from before gifts were sales, or imported. */
  purchase_id: string | null;
  /** Its Purchase was Refunded: the backend refuses every edit (`package_voided`). */
  voided: boolean;
}

export interface PackageActionLabel {
  action: PackageAction;
  label: string;
}

function edits(p: PackageMenuInput): PackageActionLabel[] {
  const out: PackageActionLabel[] = [];
  if (p.kind !== "unlimited") out.push({ action: "credits", label: p.kind === "pt" ? "Change sessions" : "Change credits" });
  // Every kind expires, PT included — a PT package carries its own validity in
  // days like a Credit Bundle does. A blank date returns any kind to Dormant
  // (§8): every package starts there and Activates on its first booking.
  out.push({ action: "expiry", label: "Change valid until" });
  // Only an Unlimited Plan has a Home Location to extend or move.
  if (p.kind === "unlimited") {
    out.push({
      action: "cross_location",
      label: p.cross_location_paid_sgd !== null ? "Change Cross-Location Add-On" : "Add Cross-Location Add-On",
    });
    out.push({ action: "home_location", label: "Change home studio" });
  }
  // Only a PT Package has a Bound Instructor — one sold open is bound from here.
  if (p.kind === "pt") out.push({ action: "bound_instructor", label: "Change instructor" });
  return out;
}

/** What an admin can do to one package. The first word of a change is its button's, beside the fact it changes. */
export function packageActions(p: PackageMenuInput): PackageActionLabel[] {
  const out = p.voided ? [] : edits(p);
  // Always offered on a purchase that reached Stripe — attendance is a notice
  // inside the dialog, never a reason to hide the button (§14). Withheld only
  // while a Refund is already on its way and there is nothing left to ask
  // Stripe for; a part-issued one is offered again to return the rest.
  if (p.refundable && p.refund_progress !== "processing") {
    out.push({ action: "refund", label: p.complimentary ? "Take back gift…" : refundActionLabel(p) });
  }
  // A free package with no sale behind it has nothing to refund, so it is
  // removed. The backend is what knows whether a class it paid for has been held.
  if (p.complimentary && p.purchase_id === null) {
    out.push({ action: "remove", label: "Remove free package…" });
  }
  return out;
}
