import type { Api } from "@/lib/api";
import { formatDate } from "./formatters";
import type { RefundProgress } from "./refund-copy";

/**
 * Partial payments: every purchase a member has part-paid and not finished, as
 * `GET /portal/admin/purchases` sends them. Every rule and every total is the
 * backend's (`be/src/services/billing/open-purchases.ts`).
 */
export interface PartialPayment {
  id: string;
  item_name: string;
  /** All three null once the member was permanently deleted. */
  client_id: string | null;
  client_name: string | null;
  client_phone: string | null;
  /** When they began paying for it. */
  created_at: string;
  paid_sgd: string;
  outstanding_sgd: string;
  last_payment_at: string;
  /** Whole days since the last payment. */
  days_silent: number;
  /** Long enough without a payment for the menu's badge and the bell to count it. */
  silent: boolean;
  payment_count: number;
  /** What the studio still holds, so what the Refund gives back. */
  refund_amount_sgd: string;
  /** Whether a Refund is already on its way: the button is withheld while one is. */
  refund_progress: RefundProgress;
}

export interface PartialPayments {
  /** The longest without a payment first. */
  purchases: PartialPayment[];
  /** What the studio holds on them all: Finance's own figure. */
  held_sgd: string;
  outstanding_sgd: string;
  silent_after_days: number;
}

export const listPartialPayments = (api: Api) => api.get<PartialPayments>("/portal/admin/purchases");

/** When they began paying: "Started 4 Dec 2026". */
export const startedLine = (timezone: string, p: Pick<PartialPayment, "created_at">) => `Started ${formatDate(timezone, p.created_at, "d MMM yyyy")}`;

/** How long ago the last payment landed: "41 days ago". */
export function lastPaid(days: number): string {
  if (days < 1) return "Less than a day ago";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/**
 * What already went back in Stripe out of what was paid, or null: it is why the
 * studio holds less on a row than its Paid says.
 */
export function returnedSgd(p: Pick<PartialPayment, "paid_sgd" | "refund_amount_sgd">): string | null {
  const cents = Math.round(Number(p.paid_sgd) * 100) - Math.round(Number(p.refund_amount_sgd) * 100);
  return cents > 0 ? (cents / 100).toFixed(2) : null;
}
