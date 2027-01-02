"use client";
import { useState } from "react";
import { Link } from "@/components/ui/link";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useAttention } from "@/components/attention/attention-provider";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ConfirmArrived } from "@/components/paynow/confirm-arrived";
import {
  Button,
  Cell,
  ColumnHead,
  DataTable,
  Dialog,
  DialogFooter,
  Label,
  NARROW,
  TableCard,
  TableHead,
  TableRow,
  Textarea,
  WIDE,
} from "@/components/ui";
import { formatSgd } from "@/lib/formatters";
import { confirmPaynowPayment, rejectPaynowPayment, saidPaidAt, type PaynowPayment } from "@/lib/paynow";
import { refusalMessage } from "@/lib/refusal-message";
import { useBusy } from "@/lib/use-busy";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

export const CHECK_BANK_FIRST = "Check your bank account first. A screenshot isn’t proof.";

/** The two things an admin can decide of a payment. Each answers whether it went through. */
export function usePaynowDecisions(onChanged: () => void | Promise<void>) {
  const { api } = useWorkspace();
  const attention = useAttention();

  async function decide(work: () => Promise<unknown>, done: string): Promise<boolean> {
    let decided = false;
    try {
      await work();
      toast.success(done);
      decided = true;
    } catch (err) {
      toast.error(refusalMessage(err, "That didn’t work. Check your connection and try again."), { duration: 12000 });
    }
    // Refused or not: another admin may have decided it first.
    await onChanged();
    attention.refresh();
    return decided;
  }

  return {
    confirm: (p: PaynowPayment) =>
      decide(() => confirmPaynowPayment(api!, p.id), `Payment confirmed. ${p.client_name} has ${p.item_name}.`),
    reject: (p: PaynowPayment, reason: string) =>
      decide(() => rejectPaynowPayment(api!, p.id, reason), "Marked as not received. Nothing was added to their account."),
  };
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_6rem_9rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1fr)_7rem_19rem]";

/**
 * PayNow payments members say they made, each with the two things an admin can
 * decide: the money arrived, or it did not. Neither is one press: confirming
 * asks again in the row, and not received asks for its reason.
 */
export function PendingPaynowPayments({
  payments,
  highlightId = null,
  onChanged,
}: {
  payments: readonly PaynowPayment[];
  /** The payment a bell link named. */
  highlightId?: string | null;
  onChanged: () => void | Promise<void>;
}) {
  const { confirm, reject } = usePaynowDecisions(onChanged);
  const [rejecting, setRejecting] = useState<PaynowPayment | null>(null);

  return (
    <>
      <p className="mb-2.5 text-sm text-muted">{CHECK_BANK_FIRST}</p>
      <TableCard>
        <DataTable label="PayNow payments to confirm">
          <TableHead columns={COLUMNS}>
            <ColumnHead>Customer</ColumnHead>
            <ColumnHead>Item</ColumnHead>
            <ColumnHead>Says they paid</ColumnHead>
            <ColumnHead end>Amount</ColumnHead>
            <ColumnHead>
              <span className="sr-only">Decide</span>
            </ColumnHead>
          </TableHead>
          {payments.map((p) => (
            <PendingRow
              key={p.id}
              payment={p}
              highlighted={p.id === highlightId}
              onConfirm={async () => void (await confirm(p))}
              onReject={() => setRejecting(p)}
            />
          ))}
        </DataTable>
      </TableCard>

      {rejecting && (
        <RejectPaynowDialog
          payment={rejecting}
          onReject={async (reason) => {
            if (await reject(rejecting, reason)) setRejecting(null);
          }}
          onClose={() => setRejecting(null)}
        />
      )}
    </>
  );
}

function PendingRow({
  payment: p,
  highlighted,
  onConfirm,
  onReject,
}: {
  payment: PaynowPayment;
  highlighted: boolean;
  onConfirm: () => Promise<void>;
  onReject: () => void;
}) {
  const timezone = useStudioZone();
  const [asking, setAsking] = useState(false);
  const amount = formatSgd(Number(p.amount_sgd), { cents: true });
  const said = p.submitted_at ? saidPaidAt(timezone, p.submitted_at) : "–";
  return (
    <TableRow
      columns={COLUMNS}
      id={`payment-${p.id}`}
      className={cn("items-start", highlighted && "ring-2 ring-inset ring-accent")}
    >
      <Cell>
        <Link href={`/admin/customers/${p.client_id}`} className="tap-area font-semibold hover:text-accent hover:underline">
          {p.client_name}
        </Link>
        {p.client_phone && <p className="text-xs text-muted">{p.client_phone}</p>}
        <div className={cn(NARROW, "text-xs text-muted")}>
          <p>{p.item_name}</p>
          <p>{said}</p>
        </div>
      </Cell>
      <Cell className={WIDE}>{p.item_name}</Cell>
      <Cell className={cn(WIDE, "text-muted")}>{said}</Cell>
      <Cell end className="font-semibold">
        {amount}
      </Cell>
      <Cell className="col-span-full mt-2.5 @[640px]:col-span-1 @[640px]:-my-1.5">
        <div className="flex flex-wrap gap-2 @[640px]:justify-end">
          <ConfirmArrived payment={p} label="Confirm" asking={asking} onAsking={setAsking} onConfirm={onConfirm}>
            <Button
              size="sm"
              variant="secondary"
              onClick={onReject}
              aria-label={`Not received: ${amount} from ${p.client_name}, ${p.item_name}`}
            >
              Not received
            </Button>
          </ConfirmArrived>
        </div>
      </Cell>
    </TableRow>
  );
}

export function RejectPaynowDialog({
  payment,
  onReject,
  onClose,
}: {
  payment: PaynowPayment;
  onReject: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Mark as not received?"
      busy={busy}
      description={`${payment.client_name} won’t get ${payment.item_name}. If the money turns up later, you can still confirm it from the list of past payments.`}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!reason.trim()) return;
          void run(() => onReject(reason.trim()));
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
