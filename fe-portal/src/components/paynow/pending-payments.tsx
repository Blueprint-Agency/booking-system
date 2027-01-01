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

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_6rem_9rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1fr)_7rem_19rem]";
const COLUMNS_OF_ONE_CUSTOMER =
  "@[640px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_6rem_9rem] @[900px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_7rem_19rem]";

/**
 * PayNow payments members say they made, each with the two things an admin can
 * decide: the money arrived, or it did not. On the PayNow page for the whole
 * studio, and on a customer's own page for theirs. Neither is one press:
 * confirming asks again in the row, and not received asks for its reason.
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
  const [rejecting, setRejecting] = useState<PaynowPayment | null>(null);
  const columns = showCustomer ? COLUMNS : COLUMNS_OF_ONE_CUSTOMER;

  async function decide(work: () => Promise<unknown>, done: string) {
    try {
      await work();
      toast.success(done);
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
      <p className="mb-2.5 text-sm text-muted">Check your bank account first. A screenshot isn’t proof.</p>
      <TableCard>
        <DataTable label="PayNow payments to confirm">
          <TableHead columns={columns}>
            {showCustomer && <ColumnHead>Customer</ColumnHead>}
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
              columns={columns}
              showCustomer={showCustomer}
              highlighted={p.id === highlightId}
              onConfirm={() =>
                decide(() => confirmPaynowPayment(api!, p.id), `Payment confirmed. ${p.client_name} has ${p.item_name}.`)
              }
              onReject={() => setRejecting(p)}
            />
          ))}
        </DataTable>
      </TableCard>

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

function PendingRow({
  payment: p,
  columns,
  showCustomer,
  highlighted,
  onConfirm,
  onReject,
}: {
  payment: PaynowPayment;
  columns: string;
  showCustomer: boolean;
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
      columns={columns}
      id={`payment-${p.id}`}
      className={cn("items-start", highlighted && "ring-2 ring-inset ring-accent")}
    >
      {showCustomer && (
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
      )}
      <Cell className={showCustomer ? WIDE : undefined}>
        <span className={showCustomer ? undefined : "font-semibold"}>{p.item_name}</span>
        {!showCustomer && <p className={cn(NARROW, "text-xs text-muted")}>{said}</p>}
      </Cell>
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
