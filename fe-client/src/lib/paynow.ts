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
  /** When the member said they had paid. Null on a cancelled one: a newer checkout replaced it first. */
  submitted_at: string | null;
  /** Why the studio could not find the payment. Only on a rejected one. */
  reject_reason: string | null;
  created_at: string;
}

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

  return { payments, loading, failed };
}
