"use client";
import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useAttention } from "@/components/attention/attention-provider";
import { Button, Dialog, DialogFooter, Label, Textarea } from "@/components/ui";
import { formatRelative } from "@/lib/formatters";
import { confirmPaynowPayment, rejectPaynowPayment, type PaynowPayment } from "@/lib/paynow";
import { refusalMessage } from "@/lib/refusal-message";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * PayNow payments members say they made, each with the two things an admin can
 * decide: the money arrived, or it did not. On the PayNow page for the whole
 * studio, and on a customer's own page for theirs. Both decisions go through a
 * dialog: confirming grants what was bought, and that is not undone by a click.
 */
export function PendingPaynowPayments({
  payments,
  highlightId = null,
  showCustomer = false,
  onChanged,
}: {
  payments: readonly PaynowPayment[];
  /** The payment a bell link named. */
  highlightId?: string | null;
  /** Name the customer on each row: off on the customer's own page. */
  showCustomer?: boolean;
  onChanged: () => void | Promise<void>;
}) {
  const { api } = useWorkspace();
  const attention = useAttention();
  const [confirming, setConfirming] = useState<PaynowPayment | null>(null);
  const [rejecting, setRejecting] = useState<PaynowPayment | null>(null);

  async function decide(work: () => Promise<unknown>, done: string) {
    try {
      await work();
      toast.success(done);
      setConfirming(null);
      setRejecting(null);
    } catch (err) {
      toast.error(refusalMessage(err, "That didn’t work. Check your connection and try again."), { duration: 12000 });
    }
    // Refused or not: another admin may have decided it first.
    await onChanged();
    attention.refresh();
  }

  return (
    <>
      <ul className="space-y-3">
        {payments.map((p) => (
          <li
            key={p.id}
            id={`payment-${p.id}`}
            className={cn(
              "rounded-xl border border-warning/40 bg-warning/5 px-4 py-4 shadow-soft sm:px-5",
              p.id === highlightId && "ring-2 ring-accent",
            )}
          >
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium text-ink">{p.item_name}</p>
                <p className="mt-1 text-xs text-muted">
                  {showCustomer && (
                    <>
                      <Link
                        href={`/admin/customers/${p.client_id}`}
                        className="underline underline-offset-2 hover:text-ink"
                      >
                        {p.client_name}
                      </Link>
                      {p.client_phone ? ` · ${p.client_phone}` : ""} ·{" "}
                    </>
                  )}
                  says they paid {p.submitted_at ? formatRelative(p.submitted_at) : ""}
                </p>
              </div>
              <p className="shrink-0 text-lg font-semibold tabular-nums text-ink">S${p.amount_sgd}</p>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setRejecting(p)}>
                Not received
              </Button>
              <Button size="sm" onClick={() => setConfirming(p)}>
                Confirm payment
              </Button>
            </div>
          </li>
        ))}
      </ul>

      {confirming && (
        <ConfirmDialog
          payment={confirming}
          onConfirm={() =>
            decide(
              () => confirmPaynowPayment(api!, confirming.id),
              `Payment confirmed. ${confirming.client_name} has ${confirming.item_name}.`,
            )
          }
          onClose={() => setConfirming(null)}
        />
      )}
      {rejecting && (
        <RejectDialog
          payment={rejecting}
          onReject={(reason) =>
            decide(() => rejectPaynowPayment(api!, rejecting.id, reason), "Marked as not received. Nothing was added to their account.")
          }
          onClose={() => setRejecting(null)}
        />
      )}
    </>
  );
}

function ConfirmDialog({
  payment,
  onConfirm,
  onClose,
}: {
  payment: PaynowPayment;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()} title="Confirm this payment?">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted">Customer</dt>
        <dd className="break-words font-medium text-ink">{payment.client_name}</dd>
        <dt className="text-muted">Bought</dt>
        <dd className="break-words font-medium text-ink">{payment.item_name}</dd>
        <dt className="text-muted">Amount</dt>
        <dd className="font-medium tabular-nums text-ink">S${payment.amount_sgd}</dd>
      </dl>
      <div className="mt-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-ink">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" />
        <p>
          Check that S${payment.amount_sgd} is in the studio’s bank account first. A screenshot from the customer isn’t
          proof.
        </p>
      </div>
      <p className="mt-3 text-sm text-muted">
        Confirming records the payment, adds the purchase to their account and emails them a receipt.
      </p>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onConfirm();
            setBusy(false);
          }}
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          Yes, the money has arrived
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function RejectDialog({
  payment,
  onReject,
  onClose,
}: {
  payment: PaynowPayment;
  onReject: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title="Mark as not received?"
      dirty={busy ? false : undefined}
      description={`${payment.client_name} won’t get ${payment.item_name}. If the money turns up later, you can still confirm it from the list of past payments.`}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!reason.trim() || busy) return;
          setBusy(true);
          await onReject(reason.trim());
          setBusy(false);
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="paynow-reject-reason">Reason (the customer sees this)</Label>
          <Textarea
            id="paynow-reject-reason"
            rows={3}
            maxLength={500}
            required
            autoFocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={`e.g. We can’t find a payment of S$${payment.amount_sgd} in our account.`}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!reason.trim() || busy}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Not received
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
