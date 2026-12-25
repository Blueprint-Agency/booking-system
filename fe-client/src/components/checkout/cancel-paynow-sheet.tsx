"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Portal } from "@/components/ui/portal";
import {
  NOTE,
  SHEET_ACTIONS,
  SHEET_BACKDROP,
  SHEET_HANDLE,
  SHEET_PANEL,
  SHEET_TEXT,
  SHEET_TITLE,
} from "@/components/ui/styles";
import { apiErrorCode, useApi } from "@/lib/api";
import { ERROR_CODES } from "@/lib/error-codes";
import type { PaynowPaymentPage } from "@/lib/paynow";
import { reportError } from "@/lib/report-error";
import { useBodyScrollLock } from "@/lib/use-body-scroll-lock";
import { useFocusTrap } from "@/lib/use-focus-trap";
import { cn, formatSgd } from "@/lib/utils";

/**
 * "Cancel this request?": for a member who said they paid by mistake. Asked
 * first because one who did pay should leave it for the studio to find.
 */
export function CancelPaynowSheet({
  payment,
  onCancelled,
  onStale,
  onClose,
}: {
  payment: PaynowPaymentPage;
  onCancelled: (payment: PaynowPaymentPage) => void;
  /** The studio decided it first: read it again. */
  onStale: () => void;
  onClose: () => void;
}) {
  const api = useApi();
  const [cancelling, setCancelling] = useState(false);
  const [failed, setFailed] = useState(false);
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  useBodyScrollLock(true);

  async function confirm() {
    setCancelling(true);
    setFailed(false);
    try {
      onCancelled(await api.post<PaynowPaymentPage>(`/me/paynow/${payment.id}/cancel`, {}));
    } catch (err) {
      if (apiErrorCode(err) === ERROR_CODES.paynow_payment_not_pending) {
        onStale();
        return;
      }
      reportError(err, { scope: "paynow-cancel" });
      setFailed(true);
      setCancelling(false);
    }
  }

  return (
    <Portal>
      <div className={SHEET_BACKDROP} onClick={() => !cancelling && onClose()}>
        <div
          ref={trapRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="cancel-paynow-title"
          tabIndex={-1}
          className={SHEET_PANEL}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.key === "Escape" && !cancelling && onClose()}
        >
          <span className={SHEET_HANDLE} aria-hidden />
          <h3 id="cancel-paynow-title" className={SHEET_TITLE}>
            Cancel this request?
          </h3>
          <p className={cn(SHEET_TEXT, "break-words")}>
            {payment.item_name} · {formatSgd(payment.amount_sgd)}
          </p>
          <p className={cn(NOTE, "mt-4")}>
            Only cancel if you haven&apos;t paid. If you&apos;ve already sent the money, keep the request so the studio
            can confirm it.
          </p>
          {failed && (
            <p role="alert" className="mt-4 text-sm text-error">
              We couldn&apos;t cancel this request. Please try again.
            </p>
          )}
          <div className={SHEET_ACTIONS}>
            <button
              type="button"
              onClick={onClose}
              disabled={cancelling}
              className="min-h-[48px] rounded-full border border-ink/10 px-4 text-sm font-semibold hover:border-ink/30 transition-colors disabled:opacity-60"
            >
              Keep request
            </button>
            <button
              type="button"
              onClick={confirm}
              disabled={cancelling}
              className="min-h-[48px] inline-flex items-center justify-center gap-1.5 rounded-full bg-error px-4 text-sm font-semibold text-inverse hover:bg-error/90 transition-colors disabled:opacity-70 disabled:cursor-wait"
            >
              {cancelling && <Loader2 className="h-4 w-4 animate-spin" />}
              {cancelling ? "Cancelling…" : "Cancel request"}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
