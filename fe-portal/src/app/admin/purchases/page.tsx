"use client";
import { Suspense, useEffect, useState } from "react";
import { Link } from "@/components/ui/link";
import { useSearchParams } from "next/navigation";
import { purchaseParam, withWantedFirst } from "@/lib/attention";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { useAttention } from "@/components/attention/attention-provider";
import {
  Button,
  Cell,
  ColumnHead,
  DataTable,
  Figures,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  TableCard,
  TableHead,
  TableRow,
  Tag,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useRead } from "@/lib/use-read";
import { RefundDialog } from "@/components/clients/refund-dialog";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { runsStudio } from "@/lib/staff-role";
import { ApiError } from "@/lib/api";
import { lastPaid, listPartialPayments, returnedSgd, startedLine, type PartialPayment } from "@/lib/partial-payments";
import { refundFailureMessage, refundProgressTag, refundReplyToast, type RefundReply } from "@/lib/refund-copy";
import { formatSgd } from "@/lib/formatters";
import { cn } from "@/lib/utils";

/**
 * Every purchase a member has part-paid and not finished: money the studio is
 * holding against nothing granted, the longest without a payment first. What it
 * holds is the figure Finance shows.
 *
 * **Nothing is swept**: money moving back to a member without a person choosing
 * it is not an improvement on money sitting still. Refund is the only exit
 * offered here. A studio that would rather keep the money and be generous gives
 * a package, which is a different action on the member's own page.
 */

// `useSearchParams` (the bell's `?purchase=` link) needs a Suspense boundary.
export default function UnfinishedPurchasesPage() {
  return (
    <Suspense fallback={null}>
      <UnfinishedPurchases />
    </Suspense>
  );
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1.2fr)_6rem_6rem_minmax(0,1.1fr)_5rem] @[900px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1.3fr)_7rem_7rem_13rem_5rem]";

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

function UnfinishedPurchases() {
  const { api, role } = useWorkspace();
  // The menu's count and the bell follow a refund made here, without waiting for the next poll.
  const { refresh: refreshAttention } = useAttention();
  const search = useSearchParams();
  // The purchase the bell linked to: listed first and highlighted. If it is gone
  // (refunded, paid, dismissed) the page opens as normal.
  const wanted = purchaseParam(`?${search.toString()}`);
  // The same gate the member detail page puts on its Refund buttons.
  const canRefund = runsStudio(role);

  const [refundFor, setRefundFor] = useState<PartialPayment | null>(null);

  // Held money is never drawn as "nothing": a failed read has no rows and no
  // figures, only the failure line.
  const { read, retry: load } = useRead("held", listPartialPayments, { scope: "purchases-held" });
  const data = read.status === "loaded" ? read.data : null;
  const { visible, pagination } = usePaged(withWantedFirst(data?.purchases ?? [], wanted));

  const loaded = data !== null;
  useEffect(() => {
    if (loaded && wanted) document.getElementById(`purchase-${wanted}`)?.scrollIntoView({ block: "center" });
  }, [loaded, wanted]);

  return (
    <div>
      <PageHeader title="Partial payments" />

      {read.status === "failed" ? (
        <div className="rounded-xl border border-border bg-card">
          <LoadFailure what="the partial payments" onRetry={load} />
        </div>
      ) : !data ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card py-16 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading partial payments…
        </div>
      ) : data.purchases.length === 0 ? (
        <TableCard>
          <p className="px-6 py-10 text-center text-sm text-muted">No partial payments.</p>
        </TableCard>
      ) : (
        <>
          <Figures
            items={[
              { label: "Holding", value: money(data.held_sgd) },
              { label: "Still to collect", value: money(data.outstanding_sgd) },
            ]}
          />
          <p className="mb-3 mt-5 text-xs text-muted">Customers can’t use these until they’ve paid in full.</p>
          <TableCard>
            <DataTable label="Partial payments">
              <TableHead columns={COLUMNS}>
                <ColumnHead>Customer</ColumnHead>
                <ColumnHead>Item</ColumnHead>
                <ColumnHead end>Paid</ColumnHead>
                <ColumnHead end>Still owes</ColumnHead>
                <ColumnHead>Last paid</ColumnHead>
                <ColumnHead>
                  <span className="sr-only">Refund</span>
                </ColumnHead>
              </TableHead>
              {visible.map((p) => (
                <PartialPaymentRow
                  key={p.id}
                  payment={p}
                  silentAfterDays={data.silent_after_days}
                  highlighted={p.id === wanted}
                  onRefund={canRefund && p.refund_progress !== "processing" ? () => setRefundFor(p) : undefined}
                />
              ))}
            </DataTable>
            <Pagination {...pagination} noun="purchases" />
          </TableCard>
        </>
      )}

      {canRefund && refundFor && (
        <RefundDialog
          packageName={refundFor.item_name}
          facts={{ kind: "unfinished", amountSgd: refundFor.refund_amount_sgd }}
          notice={null}
          paymentCount={refundFor.payment_count}
          onConfirm={async (reason) => {
            const purchaseId = refundFor.id;
            try {
              const res = await api!.post<RefundReply & { returned_line: string }>(
                `/portal/admin/purchases/${purchaseId}/refund`,
                { reason },
              );
              // The backend's own sentence — "2 payments returned, totalling
              // S$120.00". One press of the button becomes one return per
              // payment, and that count is what the statement will show. A
              // Refund Stripe refused part-way is a warning, not a success.
              const t = refundReplyToast("unfinished", res, res.returned_line);
              if (t.tone === "warning") toast.warning(t.message, { duration: 15000 });
              else toast.success(t.message);
              setRefundFor(null);
            } catch (err) {
              toast.error(refundFailureMessage(err instanceof ApiError ? err.body : null));
            }
            await load();
            refreshAttention();
          }}
          onClose={() => setRefundFor(null)}
        />
      )}
    </div>
  );
}

function PartialPaymentRow({
  payment: p,
  silentAfterDays,
  highlighted,
  onRefund,
}: {
  payment: PartialPayment;
  silentAfterDays: number;
  /** The one a bell link named. */
  highlighted: boolean;
  /** Left out where there is nothing to refund, or a refund is already on its way. */
  onRefund?: () => void;
}) {
  const timezone = useStudioZone();
  const name = p.client_name ?? "Deleted member";
  const started = startedLine(timezone, p);
  const progress = refundProgressTag(p.refund_progress);
  const returned = returnedSgd(p);
  const when = lastPaid(p.days_silent);
  const returnedLine = returned && <p className="text-xs text-muted">{money(returned)} refunded</p>;
  const progressTag = progress && <Tag tone={progress.tone === "error" ? "red" : "amber"}>{progress.label}</Tag>;
  return (
    <TableRow
      columns={COLUMNS}
      id={`purchase-${p.id}`}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("grid-rows-[auto_1fr] items-start @[640px]:grid-rows-none", highlighted && "ring-2 ring-inset ring-accent")}
    >
      <Cell className="row-span-2 @[640px]:row-span-1">
        {p.client_id ? (
          <Link href={`/admin/customers/${p.client_id}`} className="font-semibold hover:text-accent hover:underline">
            {name}
          </Link>
        ) : (
          <span className="font-semibold">{name}</span>
        )}
        {p.client_phone && (
          <p className="text-xs">
            <a href={`tel:${p.client_phone.replace(/\s/g, "")}`} className="inline-block font-medium text-accent hover:underline pointer-coarse:py-1.5">
              {p.client_phone}
            </a>
          </p>
        )}
        <div className={cn(NARROW, "text-xs text-muted")}>
          <p>{p.item_name}</p>
          <p>{started}</p>
          <p>
            Paid {money(p.paid_sgd)}, {when.charAt(0).toLowerCase() + when.slice(1)}
          </p>
          {returnedLine}
        </div>
      </Cell>
      <Cell className={WIDE}>
        {p.item_name}
        <p className="text-xs text-muted">{started}</p>
      </Cell>
      <Cell end className={WIDE}>
        {money(p.paid_sgd)}
        {returnedLine}
      </Cell>
      <Cell end className="font-semibold">
        <span className={cn(NARROW, "block text-xs font-medium text-muted")}>Still owes</span>
        {money(p.outstanding_sgd)}
      </Cell>
      <Cell className={WIDE}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {when}
          {p.silent && <Tag tone="amber">{silentAfterDays}+ days</Tag>}
          {progressTag}
        </div>
      </Cell>
      <Cell end className="col-start-2 @[640px]:col-start-auto">
        {onRefund && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onRefund}
            aria-label={`Refund ${money(p.refund_amount_sgd)} to ${name}`}
            className="-mr-3 text-error hover:bg-error/10 hover:text-error @[640px]:-my-1.5"
          >
            Refund
          </Button>
        )}
      </Cell>
      {(p.silent || progressTag) && (
        <Cell className={cn(NARROW, "col-span-full mt-1.5")}>
          <div className="flex flex-wrap gap-1.5">
            {p.silent && <Tag tone="amber">No payment for {silentAfterDays}+ days</Tag>}
            {progressTag}
          </div>
        </Cell>
      )}
    </TableRow>
  );
}
