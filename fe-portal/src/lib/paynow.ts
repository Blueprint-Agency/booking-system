import { ApiError, type Api } from "@/lib/api";
import { refusalCode } from "./access-refusal";
import { ALREADY_REFUNDED, type SaleSold } from "./refund-copy";
import { refusalMessage } from "./refusal-message";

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
  api.get<{ pending: PaynowPayment[]; decided: PaynowPayment[] }>(`${BASE}/payments`);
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

/** What a decided payment came to, for its badge. */
export function decisionTag(p: Pick<PaynowPayment, "status" | "refunded">): {
  label: string;
  tone: "sage" | "error" | "neutral";
} {
  if (p.refunded) return { label: "Refunded", tone: "neutral" };
  if (p.status === "cancelled") return { label: "Cancelled by customer", tone: "neutral" };
  return p.status === "confirmed" ? { label: "Confirmed", tone: "sage" } : { label: "Not received", tone: "error" };
}

/** The message as a member's WhatsApp will show it, with a made-up sale in its placeholders. */
export function messagePreview(template: string): string {
  const example: Record<string, string> = { package: "10-class pack", price: "S$180.00", name: "Mei Tan" };
  return template.replace(/\{(package|price|name)\}/g, (_, key: string) => example[key]!);
}
