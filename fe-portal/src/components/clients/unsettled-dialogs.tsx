"use client";
import { useState } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { DangerAction, DetailFooter } from "@/components/clients/detail-footer";
import { ConfirmArrived } from "@/components/paynow/confirm-arrived";
import { CHECK_BANK_FIRST, RejectPaynowDialog, usePaynowDecisions } from "@/components/paynow/pending-payments";
import { Button, Dialog, DialogFooter, FactRows, Notice, StatusTag } from "@/components/ui";
import type { ApiOpenPurchase } from "@/lib/customer-profile";
import { formatDate, formatSgd } from "@/lib/formatters";
import { saidPaidAt, type PaynowPayment } from "@/lib/paynow";
import { refundProgressStatus, unfinishedRefundSgd } from "@/lib/refund-copy";

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

/** One PayNow payment they say they made: it arrived, or it did not. Neither is one press. */
export function PaynowDialog({
  payment,
  onChanged,
  onClose,
}: {
  payment: PaynowPayment;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const { confirm, reject } = usePaynowDecisions(onChanged);
  const [asking, setAsking] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Confirm this PayNow payment?">
      <FactRows
        rows={[
          { label: "Item", value: payment.item_name },
          { label: "Amount", value: money(payment.amount_sgd) },
          { label: "Says they paid", value: payment.submitted_at ? saidPaidAt(timezone, payment.submitted_at) : "–" },
        ]}
      />
      <Notice tone="amber" className="mt-3">
        {CHECK_BANK_FIRST}
      </Notice>
      <DialogFooter className="flex-row flex-wrap justify-end sm:justify-end [&>*]:w-auto">
        <ConfirmArrived
          payment={payment}
          label="Confirm"
          asking={asking}
          onAsking={setAsking}
          onConfirm={async () => void (await confirm(payment))}
        >
          <Button
            size="sm"
            variant="ghost"
            className="-ml-3 mr-auto text-error hover:bg-error/10 hover:text-error"
            aria-haspopup="dialog"
            onClick={() => setRejecting(true)}
          >
            Not received…
          </Button>
        </ConfirmArrived>
      </DialogFooter>
      {rejecting && (
        <RejectPaynowDialog
          payment={payment}
          onReject={async (reason) => {
            if (await reject(payment, reason)) setRejecting(false);
          }}
          onClose={() => setRejecting(false)}
        />
      )}
    </Dialog>
  );
}

/**
 * A purchase they started paying for and have not finished. Its Refund is the
 * money's only way out: nothing was delivered, so it closes the purchase and
 * that is all it does.
 */
export function PartPaidDialog({
  purchase: p,
  onRefund,
  onClose,
}: {
  purchase: ApiOpenPurchase;
  /** Left out for a read-only viewer. */
  onRefund?: () => void;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const progress = refundProgressStatus(p.refund_progress);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={p.item_name} description="Part-paid">
      <FactRows
        rows={[
          progress && { label: "Status", value: <StatusTag status={progress} /> },
          {
            label: "Paid so far",
            value: `${money(p.paid_sgd)} of ${money(p.total_sgd)}`,
            note: p.part_paid_at && `Since ${formatDate(timezone, p.part_paid_at, "d MMM yyyy")}`,
          },
          { label: "Still to pay", value: money(p.outstanding_sgd) },
        ]}
      />
      <Notice tone="amber" className="mt-3">
        Nothing to use yet: no plan, no credits, no place held. Don’t check this customer in against it.
      </Notice>
      <DetailFooter
        onClose={onClose}
        danger={
          onRefund &&
          p.refund_progress !== "processing" && (
            <DangerAction onClick={onRefund}>Refund {money(unfinishedRefundSgd(p))}…</DangerAction>
          )
        }
      />
    </Dialog>
  );
}
