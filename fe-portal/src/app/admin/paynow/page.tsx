"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { BadgeCheck, Loader2, Settings } from "lucide-react";
import { toast } from "sonner";
import { useAttention } from "@/components/attention/attention-provider";
import { RefundDialog } from "@/components/clients/refund-dialog";
import { PendingPaynowPayments } from "@/components/paynow/pending-payments";
import { Badge, Button, Dialog, DialogFooter, EmptyState, LoadFailure, PageHeader, Pagination, usePaged } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDateTime } from "@/lib/formatters";
import {
  confirmPaynowPayment,
  decisionTag,
  listPaynowPayments,
  paymentParam,
  refundedHere,
  refundPaynowPayment,
  undoable,
  undoPaynowConfirmation,
  type PaynowPayment,
} from "@/lib/paynow";
import { REFUND_RECORDED_BY_HAND } from "@/lib/refund-copy";
import { refusalMessage } from "@/lib/refusal-message";
import { useBusy } from "@/lib/use-busy";
import { useRead } from "@/lib/use-read";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * PayNow payments: what members say they paid to the studio's own QR, for an
 * admin to check against the bank and confirm, and what was decided before.
 * Admins only; the backend refuses instructors.
 */
export default function PaynowPaymentsPage() {
  const { read, retry } = useRead("paynow-payments", listPaynowPayments, { scope: "paynow-payments" });
  // The last list read stays up while a decision re-reads it.
  const [shown, setShown] = useState<{ pending: PaynowPayment[]; decided: PaynowPayment[] } | null>(null);
  useEffect(() => {
    if (read.status === "loaded") setShown(read.data);
  }, [read]);
  const [wanted] = useState(() => (typeof window === "undefined" ? null : paymentParam(window.location.search)));
  const loaded = shown !== null;
  useEffect(() => {
    if (loaded && wanted) document.getElementById(`payment-${wanted}`)?.scrollIntoView({ block: "center" });
  }, [loaded, wanted]);

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader
        title="PayNow payments"
        description="Customers who say they paid your PayNow QR. Check each one against your bank, then confirm it to give them what they bought."
        actions={
          <Link
            href="/admin/paynow-settings"
            className="inline-flex items-center gap-1.5 text-sm text-muted underline-offset-2 hover:text-ink hover:underline"
          >
            <Settings className="h-4 w-4" /> PayNow settings
          </Link>
        }
      />

      {read.status === "failed" ? (
        <div className="rounded-xl border border-border bg-card">
          <LoadFailure what="the PayNow payments" onRetry={retry} />
        </div>
      ) : !shown ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card py-16 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading PayNow payments…
        </div>
      ) : (
        <>
          <section aria-labelledby="paynow-pending">
            <h2 id="paynow-pending" className="mb-3 text-base font-semibold text-ink">
              To confirm
              {shown.pending.length > 0 && (
                <span className="ml-1.5 font-normal text-muted">{shown.pending.length}</span>
              )}
            </h2>
            {shown.pending.length === 0 ? (
              <div className="rounded-xl border border-border bg-card shadow-soft">
                <EmptyState
                  icon={BadgeCheck}
                  title="Nothing to confirm"
                  description="When a customer says they paid by PayNow, it shows here."
                />
              </div>
            ) : (
              <PendingPaynowPayments payments={shown.pending} highlightId={wanted} showCustomer onChanged={retry} />
            )}
          </section>
          {shown.decided.length > 0 && <Decided payments={shown.decided} onChanged={retry} />}
        </>
      )}
    </div>
  );
}

function Decided({ payments, onChanged }: { payments: PaynowPayment[]; onChanged: () => void }) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const attention = useAttention();
  const { visible, pagination } = usePaged(payments);
  const [undoing, setUndoing] = useState<PaynowPayment | null>(null);
  const [refunding, setRefunding] = useState<PaynowPayment | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  async function confirmLate(p: PaynowPayment) {
    setConfirming(p.id);
    try {
      await confirmPaynowPayment(api!, p.id);
      toast.success(`Payment confirmed. ${p.client_name} has ${p.item_name}.`);
    } catch (err) {
      toast.error(refusalMessage(err, "That didn’t work. Check your connection and try again."), { duration: 12000 });
    }
    setConfirming(null);
    onChanged();
  }

  async function undo(p: PaynowPayment) {
    try {
      await undoPaynowConfirmation(api!, p.id);
      toast.success("Confirmation undone. The payment is back under To confirm.");
    } catch (err) {
      toast.error(refusalMessage(err, "That didn’t work. Check your connection and try again."), { duration: 12000 });
    }
    setUndoing(null);
    onChanged();
    // It waits on staff again: the badge and the bell count it.
    attention.refresh();
  }

  return (
    <section aria-labelledby="paynow-decided">
      <h2 id="paynow-decided" className="mb-3 text-base font-semibold text-ink">
        Past payments
      </h2>
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
        <ul className="divide-y divide-border">
          {visible.map((p) => {
            const tag = decisionTag(p);
            return (
              <li key={p.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
                    <span className="break-words">{p.item_name}</span>
                    <Badge tone={tag.tone}>{tag.label}</Badge>
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    <Link href={`/admin/customers/${p.client_id}`} className="underline underline-offset-2 hover:text-ink">
                      {p.client_name}
                    </Link>
                    {p.decided_at ? ` · ${formatDateTime(timezone, p.decided_at)}` : ""}
                    {p.decided_by_name ? ` · by ${p.decided_by_name}` : ""}
                  </p>
                  {p.status === "rejected" && p.reject_reason && (
                    <p className="mt-1 break-words text-xs text-muted">Told the customer: {p.reject_reason}</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <span className="text-sm font-semibold tabular-nums text-ink">S${p.amount_sgd}</span>
                  {undoable(p) && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setUndoing(p)}
                      aria-label={`Undo the confirmation of S$${p.amount_sgd} from ${p.client_name}`}
                    >
                      Undo
                    </Button>
                  )}
                  {refundedHere(p) && (
                    <Button size="sm" variant="ghost" onClick={() => setRefunding(p)} className="text-error hover:bg-error/10 hover:text-error">
                      Refund
                    </Button>
                  )}
                  {(p.status === "rejected" || p.status === "cancelled") && (
                    <LateConfirm payment={p} busy={confirming === p.id} onConfirm={() => confirmLate(p)} />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        <Pagination {...pagination} noun="payments" />
      </div>

      {undoing && <UndoDialog payment={undoing} onUndo={() => undo(undoing)} onClose={() => setUndoing(null)} />}
      {refunding && (
        <RefundDialog
          packageName={refunding.item_name}
          facts={{ kind: "sale", amountSgd: refunding.amount_sgd }}
          notice={null}
          byHand
          onConfirm={async (reason) => {
            try {
              await refundPaynowPayment(api!, refunding.id, reason);
              toast.success(REFUND_RECORDED_BY_HAND);
              setRefunding(null);
            } catch (err) {
              toast.error(refusalMessage(err, "The refund wasn’t recorded. Reload the page and try again."));
            }
            onChanged();
          }}
          onClose={() => setRefunding(null)}
        />
      )}
    </section>
  );
}

/** Undo a confirmation made by mistake. Asked first: the customer loses what they were given, and is emailed. */
function UndoDialog({
  payment,
  onUndo,
  onClose,
}: {
  payment: PaynowPayment;
  onUndo: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, run] = useBusy();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Undo this confirmation?"
      description="Only if you confirmed it by mistake and the money hasn’t arrived. If you’re sending the money back, refund it instead."
      busy={busy}
    >
      <ul className="list-disc space-y-1 pl-5 text-sm text-ink">
        <li>
          {payment.item_name} is taken off {payment.client_name}’s account.
        </li>
        <li>Their receipt is marked refunded, and they’re emailed that you’re checking the payment again.</li>
        <li>The payment goes back to To confirm, where you can confirm it or mark it as not received.</li>
      </ul>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="button" variant="danger" disabled={busy} onClick={() => void run(onUndo)}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          Undo confirmation
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * Confirm a payment marked not received, or cancelled by the customer, once its
 * money has turned up: asked twice, as a first confirm is.
 */
function LateConfirm({ payment, busy, onConfirm }: { payment: PaynowPayment; busy: boolean; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button size="sm" variant="secondary" onClick={() => setAsking(true)}>
        It arrived
      </Button>
    );
  }
  return (
    <Button size="sm" disabled={busy} onClick={onConfirm} aria-label={`Confirm S$${payment.amount_sgd} arrived from ${payment.client_name}`}>
      {busy && <Loader2 className="h-4 w-4 animate-spin" />}
      Confirm S${payment.amount_sgd} arrived
    </Button>
  );
}
