"use client";
import { useCallback, useEffect, useState } from "react";
import { Link } from "@/components/ui/link";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useAttention } from "@/components/attention/attention-provider";
import { RefundDialog } from "@/components/clients/refund-dialog";
import { ConfirmArrived } from "@/components/paynow/confirm-arrived";
import { PendingPaynowPayments } from "@/components/paynow/pending-payments";
import {
  Button,
  Cell,
  ColumnHead,
  DataTable,
  Dialog,
  DialogFooter,
  Figures,
  FilterBar,
  FilterSelect,
  ListCount,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  SearchField,
  TableCard,
  TableHead,
  TableRow,
  Tag,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatSgd } from "@/lib/formatters";
import {
  alreadyRefunded,
  confirmPaynowPayment,
  DECISION_OPTIONS,
  decidedLine,
  decisionTag,
  filterDecided,
  listPaynowPayments,
  paymentParam,
  paynowFailureMessage,
  refundedHere,
  refundPaynowPayment,
  saleSold,
  undoable,
  undoPaynowConfirmation,
  type Decision,
  type PaynowPayment,
  type PaynowPayments,
} from "@/lib/paynow";
import { REFUND_RECORDED_BY_HAND } from "@/lib/refund-copy";
import { refusalMessage } from "@/lib/refusal-message";
import { useBusy } from "@/lib/use-busy";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

/**
 * PayNow payments: what members say they paid to the studio's own QR, for an
 * admin to check against the bank and confirm, and what was decided before.
 * Admins only; the backend refuses instructors.
 */
export default function PaynowPaymentsPage() {
  const { read, retry } = useRead("paynow-payments", listPaynowPayments, { scope: "paynow-payments" });
  // The last list read stays up while a decision re-reads it.
  const [shown, setShown] = useState<PaynowPayments | null>(null);
  if (read.status === "loaded" && read.data !== shown) setShown(read.data);
  const [wanted] = useState(() => (typeof window === "undefined" ? null : paymentParam(window.location.search)));
  const loaded = shown !== null;
  useEffect(() => {
    if (loaded && wanted) document.getElementById(`payment-${wanted}`)?.scrollIntoView({ block: "center" });
  }, [loaded, wanted]);

  return (
    <div>
      <PageHeader
        title="PayNow payments"
        actions={
          <Link
            href="/admin/paynow-settings"
            className="tap-area text-sm font-semibold text-accent hover:underline"
          >
            PayNow settings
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
          <section aria-label="To confirm" className="space-y-5">
            <Figures
              items={[
                { label: "To confirm", value: String(shown.pending.length) },
                ...(shown.pending_sgd ? [{ label: "Waiting to be counted", value: money(shown.pending_sgd) }] : []),
              ]}
            />
            {shown.pending.length === 0 ? (
              <TableCard>
                <p className="px-6 py-10 text-center text-sm text-muted">Nothing to confirm. You’re up to date.</p>
              </TableCard>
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

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)_6rem_7rem] @[900px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_9rem_minmax(0,1fr)_7rem_10rem]";

function Decided({ payments, onChanged }: { payments: PaynowPayment[]; onChanged: () => void }) {
  const { api } = useWorkspace();
  const attention = useAttention();
  const [q, setQ] = useState("");
  const [decision, setDecision] = useState<Decision | "">("");
  const search = useCallback((typed: string) => setQ(typed), []);
  const listed = filterDecided(payments, { q, decision });
  const { visible, pagination } = usePaged(listed, `${decision} ${q}`);
  const [undoing, setUndoing] = useState<PaynowPayment | null>(null);
  const [refunding, setRefunding] = useState<PaynowPayment | null>(null);

  async function confirmLate(p: PaynowPayment) {
    try {
      await confirmPaynowPayment(api!, p.id);
      toast.success(`Payment confirmed. ${p.client_name} has ${p.item_name}.`);
    } catch (err) {
      toast.error(refusalMessage(err, "That didn’t work. Check your connection and try again."), { duration: 12000 });
    }
    onChanged();
  }

  async function undo(p: PaynowPayment) {
    try {
      await undoPaynowConfirmation(api!, p.id);
      toast.success("Confirmation undone. The payment is back under To confirm.");
    } catch (err) {
      toast.error(paynowFailureMessage(err, "That didn’t work. Check your connection and try again."), { duration: 12000 });
    }
    setUndoing(null);
    onChanged();
    // It waits on staff again: the badge and the bell count it.
    attention.refresh();
  }

  return (
    <section aria-labelledby="paynow-decided" className="mt-8">
      <h2 id="paynow-decided" className="mb-3 text-base font-semibold text-ink">
        Past payments
      </h2>
      <FilterBar
        on={decision ? 1 : 0}
        search={
          <SearchField label="Search past payments" placeholder="Search customer or item" value={q} onSearch={search} />
        }
      >
        <FilterSelect
          label="Status"
          value={decision}
          onChange={(v) => setDecision(v as Decision | "")}
          options={DECISION_OPTIONS}
        />
      </FilterBar>
      <div className="my-2">
        <ListCount
          onClear={
            q.trim() || decision
              ? () => {
                  setQ("");
                  setDecision("");
                }
              : undefined
          }
        >
          <span>{listed.length === 1 ? "1 payment" : `${listed.length} payments`}</span>
        </ListCount>
      </div>
      <TableCard>
        {listed.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm text-muted">Nothing matches these filters.</p>
        ) : (
          <DataTable label="Past payments">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Customer</ColumnHead>
              <ColumnHead>Item</ColumnHead>
              <ColumnHead>Status</ColumnHead>
              <ColumnHead>Decided</ColumnHead>
              <ColumnHead end>Amount</ColumnHead>
              <ColumnHead>
                <span className="sr-only">Change</span>
              </ColumnHead>
            </TableHead>
            {visible.map((p) => (
              <DecidedRow
                key={p.id}
                payment={p}
                onConfirm={() => confirmLate(p)}
                onUndo={() => setUndoing(p)}
                onRefund={() => setRefunding(p)}
              />
            ))}
          </DataTable>
        )}
        <Pagination {...pagination} noun="payments" />
      </TableCard>

      {undoing && <UndoDialog payment={undoing} onUndo={() => undo(undoing)} onClose={() => setUndoing(null)} />}
      {refunding && (
        <RefundDialog
          packageName={refunding.item_name}
          facts={{ kind: "sale", amountSgd: refunding.amount_sgd, sold: saleSold(refunding) }}
          notice={null}
          byHand
          onConfirm={async (reason) => {
            try {
              await refundPaynowPayment(api!, refunding.id, reason);
              toast.success(REFUND_RECORDED_BY_HAND);
              setRefunding(null);
            } catch (err) {
              toast.error(paynowFailureMessage(err, "The refund wasn’t recorded. Reload the page and try again."));
              // The list re-read below shows it as refunded: nothing is left to ask here.
              if (alreadyRefunded(err)) setRefunding(null);
            }
            onChanged();
          }}
          onClose={() => setRefunding(null)}
        />
      )}
    </section>
  );
}

/** One past payment, with what can still be changed about it. */
function DecidedRow({
  payment: p,
  onConfirm,
  onUndo,
  onRefund,
}: {
  payment: PaynowPayment;
  onConfirm: () => Promise<void>;
  onUndo: () => void;
  onRefund: () => void;
}) {
  const timezone = useStudioZone();
  const [asking, setAsking] = useState(false);
  const tag = decisionTag(p);
  const amount = money(p.amount_sgd);
  const decided = decidedLine(timezone, p);
  const action = "-mr-3 @[640px]:-my-1.5";
  return (
    <TableRow columns={COLUMNS} className="grid-rows-[auto_1fr] items-start @[640px]:grid-rows-none">
      <Cell className={cn("@[640px]:row-span-1", !asking && "row-span-2")}>
        <Link href={`/admin/customers/${p.client_id}`} className="tap-area font-semibold hover:text-accent hover:underline">
          {p.client_name}
        </Link>
        <div className={cn(NARROW, "text-xs text-muted")}>
          <p>{p.item_name}</p>
          <p>{[tag.label, decided].filter(Boolean).join(", ")}</p>
        </div>
      </Cell>
      <Cell className={WIDE}>{p.item_name}</Cell>
      <Cell className={WIDE}>
        <Tag tone={tag.tone}>{tag.label}</Tag>
      </Cell>
      <Cell className={cn(WIDE, "text-muted")}>
        {decidedLine(timezone, { ...p, decided_by_name: null }) || "–"}
        {p.decided_by_name && <p className="text-xs">{p.decided_by_name}</p>}
      </Cell>
      <Cell end className="font-semibold">
        {amount}
      </Cell>
      {/* On a phone the question takes a line of its own: its answer is wider than an amount. */}
      <Cell className={cn("@[640px]:col-span-1 @[640px]:col-start-auto", asking ? "col-span-full mt-2.5 @[640px]:mt-0" : "col-start-2")}>
        <div
          className={cn(
            "flex @[640px]:flex-row @[640px]:flex-wrap @[640px]:items-center @[640px]:justify-end",
            asking ? "flex-wrap gap-2 @[640px]:-my-1.5" : "flex-col items-end @[640px]:gap-x-3",
          )}
        >
          {undoable(p) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={onUndo}
              className={cn(action, "text-accent")}
              aria-label={`Undo the confirmation of ${amount} from ${p.client_name}`}
            >
              Undo
            </Button>
          )}
          {refundedHere(p) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={onRefund}
              className={cn(action, "text-error hover:bg-error/10 hover:text-error")}
              aria-label={`Refund ${amount} to ${p.client_name}`}
            >
              Refund
            </Button>
          )}
          {(p.status === "rejected" || p.status === "cancelled") && (
            <ConfirmArrived
              payment={p}
              label="It arrived"
              variant="ghost"
              className={cn(action, "text-accent")}
              asking={asking}
              onAsking={setAsking}
              onConfirm={onConfirm}
            />
          )}
        </div>
      </Cell>
      {p.status === "rejected" && p.reject_reason && (
        <Cell className="col-span-full text-xs text-muted">Told the customer: {p.reject_reason}</Cell>
      )}
    </TableRow>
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
