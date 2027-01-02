/**
 * Changing which package pays for a member's class booking
 * (`components/attendance/change-package.tsx`).
 *
 * Which packages can pay, why the others can't, and what a change does are the
 * backend's to decide (`be/src/services/bookings/package-change-rules.ts`): it
 * sends the reasons and the warnings as sentences. This file words the facts
 * around them, reads a refusal and makes the three calls.
 *
 * Pure but for the calls. See package-change.test.ts.
 */
import { permissionRefusal, refusalCode } from "./access-refusal";
import { ApiError, type Api } from "./api";
import { ERROR_CODES } from "./error-codes";
import { formatDate, formatSgd } from "./formatters";
import { refusalMessage } from "./refusal-message";

/** One of the member's packages, as it stands now. */
export interface ChangePackage {
  client_package_id: string;
  name: string;
  kind: "credit_bundle" | "unlimited" | "pt";
  /** Null on an Unlimited Plan. */
  remaining: number | null;
  /** What it was sold with; null on an Unlimited Plan, and where nobody recorded it. */
  total: number | null;
  /** Null while it has not started. */
  expires_at: string | null;
  not_started: boolean;
  purchased_at: string;
  amount_paid_sgd: string;
}

export interface PackageOption extends ChangePackage {
  /** Why it can't pay for the class, in words; null when it can. */
  reason_text: string | null;
}

export interface PackageOptions {
  booking: {
    id: string;
    client: { id: string; name: string };
    class: { id: string; title: string; starts_at: string };
  };
  /** What pays now; null when the booking names no package. */
  current: ChangePackage | null;
  /** Why it can't be changed, whichever is chosen; null when it can. */
  blocked: { reason: string; message: string } | null;
  can_pay: PackageOption[];
  cannot_pay: PackageOption[];
}

/** What a change does: the preview's answer, and the change's own. */
export interface PackagePlan {
  from: ChangePackage & { remaining_after: number | null };
  to: ChangePackage & { remaining_after: number | null };
  warnings: { code: string; title: string; message: string }[];
}

/* ── Words ─────────────────────────────────────────────────────────── */

const DAY = "d MMM yyyy";

/** "20 left", or "Unlimited". */
export function leftText(p: Pick<ChangePackage, "kind">, remaining: number | null): string {
  return p.kind === "unlimited" ? "Unlimited" : `${remaining ?? 0} left`;
}

/** "1 of 10". Staff can top a package up past what it was sold with, and then the count stands alone. */
function remainingText(p: ChangePackage): string {
  if (p.kind === "unlimited") return "Unlimited";
  const left = p.remaining ?? 0;
  return p.total !== null && left <= p.total ? `${left} of ${p.total}` : String(left);
}

const isOver = (p: Pick<ChangePackage, "expires_at">, now: Date) =>
  p.expires_at !== null && Date.parse(p.expires_at) <= now.getTime();

/** "Expired 12 Aug 2026"; null on a package that has not ended. */
export const expiredText = (
  timezone: string,
  p: Pick<ChangePackage, "expires_at">,
  now: Date = new Date(),
): string | null => (isOver(p, now) ? `Expired ${formatDate(timezone, p.expires_at!, DAY)}` : null);

/** What the package is, as the first panel lists it. */
export function packageFacts(timezone: string, p: ChangePackage, now: Date = new Date()): [name: string, value: string][] {
  return [
    ["Remaining", remainingText(p)],
    p.expires_at === null
      ? ["Expires", "Not started"]
      : [isOver(p, now) ? "Expired" : "Expires", formatDate(timezone, p.expires_at, DAY)],
    ["Bought", formatDate(timezone, p.purchased_at, DAY)],
    ["Price paid", formatSgd(Number(p.amount_paid_sgd), { cents: true })],
  ];
}

/** "Bought 12 Aug 2026". */
export const boughtText = (timezone: string, p: ChangePackage) => `Bought ${formatDate(timezone, p.purchased_at, DAY)}`;

/**
 * The line under a package that can pay: when it ends, or that it has not
 * started. Two of a member's packages can share a name, so one that does says
 * when it was bought too.
 */
export function optionDetail(
  timezone: string,
  p: ChangePackage,
  others: readonly ChangePackage[],
  now: Date = new Date(),
): string {
  const end =
    p.expires_at === null
      ? "Not started"
      : (expiredText(timezone, p, now) ?? `Expires ${formatDate(timezone, p.expires_at, DAY)}`);
  const twin = others.some((o) => o.client_package_id !== p.client_package_id && o.name === p.name);
  return twin ? `${end}. ${boughtText(timezone, p)}` : end;
}

/* ── Refusals ──────────────────────────────────────────────────────── */

/** Reasons the class can't be moved that are put right on the customer page instead. */
const ON_CUSTOMER_PAGE = new Set(["class_too_old", "no_package", "charge_unknown"]);

export const settledOnCustomerPage = (blocked: { reason: string }): boolean => ON_CUSTOMER_PAGE.has(blocked.reason);

export interface ChangeFailure {
  /**
   * `changed`: another package pays by now, so everything shown is out of date.
   * `refused`: a rule refused it, so the choices may have changed.
   * `failed`: no answer, or a fault; the same press may work.
   */
  kind: "changed" | "refused" | "failed";
  message: string;
}

/** What a preview or a change that did not go through means, and what to say. */
export function changeFailure(err: unknown): ChangeFailure {
  const permission = permissionRefusal(err);
  if (permission) return { kind: "refused", message: permission };
  if (!(err instanceof ApiError) || err.status >= 500) {
    return { kind: "failed", message: "Couldn’t reach the studio’s records. Check the connection and try again." };
  }
  const code = refusalCode(err.body);
  if (code === ERROR_CODES.booking_package_changed) {
    // Not "someone else": it can be this panel's own change, whose answer was lost on the way back.
    return { kind: "changed", message: "The package for this class has changed since you opened this." };
  }
  if (code === ERROR_CODES.client_package_not_found) {
    return { kind: "refused", message: "That package is no longer on this client’s account. Choose another." };
  }
  if (code === ERROR_CODES.booking_not_found) {
    return { kind: "refused", message: "This booking is no longer there. Close this and reload the page." };
  }
  return { kind: "refused", message: refusalMessage(err, `Couldn’t change the package (HTTP ${err.status}).`) };
}

/* ── The calls ─────────────────────────────────────────────────────── */

const path = (bookingId: string, what: string) => `/portal/admin/bookings/${bookingId}/${what}`;

/** From the package staff were shown to the one they chose. */
export interface PackageChoice {
  current: string;
  chosen: string;
}

const wire = (c: PackageChoice) => ({ current_client_package_id: c.current, client_package_id: c.chosen });

export const fetchPackageOptions = (api: Api, bookingId: string): Promise<PackageOptions> =>
  api.get(path(bookingId, "package-options"));

/** What the change would do. Writes nothing. */
export const previewPackageChange = (api: Api, bookingId: string, choice: PackageChoice): Promise<PackagePlan> =>
  api.get(`${path(bookingId, "package-change")}?${new URLSearchParams(wire(choice))}`);

export const changePackage = (api: Api, bookingId: string, choice: PackageChoice, reason: string): Promise<PackagePlan> =>
  api.post(path(bookingId, "package-change"), { ...wire(choice), reason });
