"use client";
import { toast } from "sonner";
import { saleRequest, type SalePayload } from "@/lib/add-package";
import { ApiError } from "@/lib/api";
import { customerEditFailure } from "@/lib/customer-refusals";
import { refundFailureMessage, refundReplyToast, type RefundKind, type RefundReply } from "@/lib/refund-copy";
import { timeClashOf, type TimeClash } from "@/lib/time-clash";
import { useWorkspace } from "@/lib/workspace-context";

/** What one press of a Refund button answers. */
interface ApiRefundReply extends RefundReply {
  /** An unfinished purchase's reply names what went back: "2 payments returned, totalling S$120.00". */
  returned_line?: string;
}

/** Saving a change to a customer: what is said of it, and the page read afresh. */
export function useCustomerEdits({
  clientId,
  reload,
  onDone,
}: {
  clientId: string;
  reload: () => Promise<void>;
  /** It went through: the form closes. A refused one stays open. */
  onDone: () => void;
}) {
  const { api } = useWorkspace();
  const path = `/portal/admin/clients/${clientId}`;

  /** `answered` is for a refusal the open form shows itself: true, and nothing more is said of it. */
  async function edit(
    action: () => Promise<unknown>,
    successMsg: string,
    answered: (err: unknown) => boolean = () => false,
  ) {
    try {
      await action();
      toast.success(successMsg);
      onDone();
      await reload();
    } catch (err) {
      if (!answered(err)) toast.error(customerEditFailure(err));
    }
  }

  /** Sell what the Add sale form holds. Answers the booking a workshop place overlaps, for the form to warn of. */
  async function sell(sale: SalePayload): Promise<TimeClash | null> {
    let clash: TimeClash | null = null;
    const request = saleRequest(sale);
    await edit(
      () => api!.post(`${path}/${request.path}`, sale),
      request.done,
      (err) => (clash = timeClashOf(err)) !== null,
    );
    return clash;
  }

  /**
   * Issue a Refund and say what happened. A Refund that Stripe took for
   * some payments and refused for the next is not an error — money moved — so
   * it is a warning naming how much went back. A refusal is reloaded after, so
   * a purchase refunded in another tab stops offering the button.
   */
  async function refund(kind: RefundKind, at: string, reason: string) {
    try {
      const res = await api!.post<ApiRefundReply>(at, { reason });
      const t = refundReplyToast(kind, res, res.returned_line);
      if (t.tone === "warning") toast.warning(t.message, { duration: 15000 });
      else toast.success(t.message);
      onDone();
    } catch (err) {
      toast.error(refundFailureMessage(err instanceof ApiError ? err.body : null));
    }
    await reload();
  }

  return { api: api!, path, edit, sell, refund };
}
