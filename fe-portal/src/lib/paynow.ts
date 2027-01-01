import { ApiError, type Api } from "@/lib/api";
import { refusalCode } from "./access-refusal";
import { formatDate, formatShortDateTime, formatTime } from "./formatters";
import { localDay } from "./local-day";
import { ALREADY_REFUNDED, type SaleSold } from "./refund-copy";
import { refusalMessage } from "./refusal-message";
import { addDays } from "./studio-time";
import type { TagTone } from "@/components/ui/tag";

/**
 * PayNow paid straight to the studio's own QR: the payments members say they
 * made, and the studio's settings for it. Mirrors
 * `be/src/routes/portal/admin/paynow.ts`; every rule is the backend's.
 */
export interface PaynowPayment {
  id: string;
  kind: "class_package" | "pt_package" | "workshop" | "merch" | "cross_location_add_on" | "corporate_package";
  item_name: string;
  amount_sgd: string;
  /** `cancelled`: the customer took it back after saying they paid. */
  status: "submitted" | "confirmed" | "rejected" | "cancelled";
  /** Confirmed, and the money since sent back. */
  refunded: boolean;
  client_id: string;
  client_name: string;
  client_email: string;
  client_phone: string | null;
  submitted_at: string | null;
  decided_at: string | null;
  decided_by_name: string | null;
  reject_reason: string | null;
}

export interface PaynowPayments {
  /** Longest waiting first. */
  pending: PaynowPayment[];
  /** What the pending ones come to. Absent from a server not yet redeployed. */
  pending_sgd?: string;
  /** Newest first. */
  decided: PaynowPayment[];
}

export interface PaynowSettings {
  enabled: boolean;
  qr_url: string | null;
  whatsapp_number: string | null;
  whatsapp_message: string;
  /** Whether customers can pay by card: the studio's Stripe account is connected. */
  card_payments: boolean;
}

/** What customers can pay with as it stands, for the PayNow switch's own line. */
export function checkoutSummary(s: Pick<PaynowSettings, "enabled" | "card_payments">): string {
  if (s.enabled) return s.card_payments ? "On. Customers choose between card and PayNow." : "On. Customers pay by PayNow only.";
  return s.card_payments
    ? "Off. Customers pay by card only. Add your QR and WhatsApp number to turn it on."
    : "Off. Customers can't pay online. Add your QR and WhatsApp number to turn it on.";
}

const BASE = "/portal/admin/paynow";

export const listPaynowPayments = (api: Api) =>
  api.get<PaynowPayments>(`${BASE}/payments`);
export const confirmPaynowPayment = (api: Api, id: string) => api.post(`${BASE}/payments/${id}/confirm`);
export const rejectPaynowPayment = (api: Api, id: string, reason: string) =>
  api.post(`${BASE}/payments/${id}/reject`, { reason });
export const undoPaynowConfirmation = (api: Api, id: string) => api.post(`${BASE}/payments/${id}/undo`);
export const refundPaynowPayment = (api: Api, id: string, reason: string) =>
  api.post(`${BASE}/payments/${id}/refund`, { reason });

export const getPaynowSettings = (api: Api) => api.get<PaynowSettings>(`${BASE}/settings`);
export const savePaynowSettings = (
  api: Api,
  settings: { enabled: boolean; whatsapp_number: string | null; whatsapp_message: string | null },
) => api.put<PaynowSettings>(`${BASE}/settings`, settings);

export function uploadPaynowQr(api: Api, file: File): Promise<PaynowSettings> {
  const form = new FormData();
  form.append("file", file);
  return api.post<PaynowSettings>(`${BASE}/settings/qr`, form);
}

/** The payment a bell link names (`?payment=`), or null. */
export function paymentParam(search: string): string | null {
  return new URLSearchParams(search).get("payment");
}

/**
 * Whether a confirmed payment is refunded from the PayNow page. A package and a
 * workshop place are refunded from the customer's own page, which shows what
 * was used first; the rest are refunded here or from that page's payments list.
 */
export function refundedHere(p: Pick<PaynowPayment, "kind" | "status" | "refunded">): boolean {
  return p.status === "confirmed" && !p.refunded && saleSold(p) !== undefined;
}

/** What the sale was of, for the Refund dialog; undefined for a package or a workshop place. */
export function saleSold(p: Pick<PaynowPayment, "kind">): SaleSold | undefined {
  return p.kind === "merch" || p.kind === "cross_location_add_on" || p.kind === "corporate_package" ? p.kind : undefined;
}

/**
 * Whether a confirmation can be undone from the PayNow page. The backend also
 * refuses one the customer has booked with; an Add-On is never undone.
 */
export function undoable(p: Pick<PaynowPayment, "kind" | "status" | "refunded">): boolean {
  return p.status === "confirmed" && !p.refunded && p.kind !== "cross_location_add_on";
}

/** Refunded from the customer's page, or by another admin, since this list was read. */
export const alreadyRefunded = (err: unknown): boolean =>
  err instanceof ApiError && refusalCode(err.body) === "already_refunded";

/** Why an Undo or a Refund here did not go through. */
export const paynowFailureMessage = (err: unknown, fallback: string): string =>
  alreadyRefunded(err) ? ALREADY_REFUNDED : refusalMessage(err, fallback);

/** What a decided payment came to, for its Status and the filter on it. */
export type Decision = "confirmed" | "rejected" | "refunded" | "cancelled";

const DECISIONS: Record<Decision, { label: string; tone: TagTone }> = {
  confirmed: { label: "Confirmed", tone: "green" },
  rejected: { label: "Not received", tone: "red" },
  refunded: { label: "Refunded", tone: "red" },
  cancelled: { label: "Cancelled by customer", tone: "red" },
};

const decisionOf = (p: Pick<PaynowPayment, "status" | "refunded">): Decision | null =>
  p.refunded ? "refunded" : p.status === "submitted" ? null : p.status;

export function decisionTag(p: Pick<PaynowPayment, "status" | "refunded">): { label: string; tone: TagTone } {
  return DECISIONS[decisionOf(p) ?? "rejected"];
}

/** The status filter on past payments: any, then each decision by name. */
export const DECISION_OPTIONS: { value: Decision | ""; label: string }[] = [
  { value: "", label: "Any status" },
  ...(Object.keys(DECISIONS) as Decision[]).map((value) => ({ value, label: DECISIONS[value].label })),
];

/** Past payments whose customer or item holds what was typed, and that came to `decision`. */
export function filterDecided(
  payments: readonly PaynowPayment[],
  { q, decision }: { q: string; decision: Decision | "" },
): PaynowPayment[] {
  const wanted = q.trim().toLowerCase();
  return payments.filter(
    (p) =>
      (!decision || decisionOf(p) === decision) &&
      (!wanted || [p.client_name, p.item_name].some((text) => text.toLowerCase().includes(wanted))),
  );
}

/** When a customer said they paid: "Today, 9:05am", "Yesterday, 8:10pm", or the day. */
export function saidPaidAt(timezone: string, iso: string, now: number | Date = Date.now()): string {
  const today = localDay(timezone, now);
  const day = localDay(timezone, iso);
  if (day === today) return `Today, ${formatTime(timezone, iso)}`;
  if (day === addDays(today, -1)) return `Yesterday, ${formatTime(timezone, iso)}`;
  return formatShortDateTime(timezone, iso);
}

/** The message as a member's WhatsApp will show it, with a made-up sale in its placeholders. */
export function messagePreview(template: string): string {
  const example: Record<string, string> = { package: "10-class pack", price: "S$180.00", name: "Mei Tan" };
  return template.replace(/\{(package|price|name)\}/g, (_, key: string) => example[key]!);
}

/** When a payment was decided, and by whom: "26 Dec 2026, 3:05pm, Jo". */
export const decidedLine = (timezone: string, p: Pick<PaynowPayment, "decided_at" | "decided_by_name">): string =>
  [p.decided_at && `${formatDate(timezone, p.decided_at, "d MMM yyyy")}, ${formatTime(timezone, p.decided_at)}`, p.decided_by_name].filter(Boolean).join(", ");
