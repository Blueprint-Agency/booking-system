"use client";

/**
 * PayNow Payments: checkouts paid by the studio's own QR and confirmed by its
 * staff. Nothing here decides anything: the backend says where each payment has
 * got to, what the member owes, which QR to show and what WhatsApp should say.
 */
import { useCallback, useEffect, useState } from "react";
import { useApi } from "@/lib/api";
import { reportError } from "@/lib/report-error";

export type PaynowStatus = "awaiting" | "submitted" | "confirmed" | "rejected" | "cancelled";

export interface PaynowPayment {
  id: string;
  kind: string;
  item_name: string;
  amount_sgd: string;
  status: PaynowStatus;
  /** When the member said they had paid. Null until they do. */
  submitted_at: string | null;
  /** Why the studio could not find the payment. Only on a rejected one. */
  reject_reason: string | null;
  /** Cancelled by a newer checkout with the same promo code, not by the member. Read with `wasReplaced`. */
  replaced?: boolean;
  created_at: string;
}

/** Can the member still cancel it? Until the studio has decided, whether or not they said they paid. */
export const canCancelPaynow = (p: PaynowPayment): boolean => p.status === "awaiting" || p.status === "submitted";

/**
 * Whether a newer checkout ended this one. A backend from before `replaced`
 * let a member cancel only what they had said they paid, so there an unpaid
 * one that is cancelled was always replaced.
 */
export const wasReplaced = (p: PaynowPayment): boolean =>
  p.status === "cancelled" && (p.replaced ?? !p.submitted_at);

/** The cancel was refused: say so without guessing why, and show it as it now stands. */
export const CANCEL_REFUSED = "This payment couldn't be cancelled. Its latest status is shown here.";

/** What cancelling takes back: a payment not made yet, or the request to confirm one. */
export const paynowNoun = (p: PaynowPayment): "payment" | "request" => (p.submitted_at ? "request" : "payment");

/** The payment on its own page. */
export interface PaynowPaymentPage extends PaynowPayment {
  /** The QR to pay, while there is still something to pay. */
  qr_url: string | null;
  /** The studio's number, and the message its settings write for this purchase. */
  whatsapp: { number: string; message: string } | null;
}

/** The member's payments still waiting on them or on the studio, and any lately rejected. */
export function usePaynowPayments() {
  const api = useApi();
  const [payments, setPayments] = useState<PaynowPayment[]>([]);
  const [loading, setLoading] = useState(true);
  // Apart from "none": a member who has paid must not read a failed read as
  // the studio having no record of it.
  const [failed, setFailed] = useState(false);

  const refetch = useCallback(async () => {
    try {
      const res = await api.get<{ payments: PaynowPayment[] }>("/me/paynow");
      setPayments(res.payments ?? []);
      setFailed(false);
    } catch (err) {
      reportError(err, { scope: "paynow-payments" });
      setPayments([]);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  /** Take one off the list at once: the server has already cancelled it. */
  const drop = useCallback((id: string) => setPayments((all) => all.filter((p) => p.id !== id)), []);

  return { payments, loading, failed, refetch, drop };
}
