"use client";
import { useStudioZone } from "@/components/brand/brand-provider";
import { CUT_SHORT, LISTED_AT_MOST } from "@/components/clients/bookings-tab";
import { DangerAction, DetailFooter } from "@/components/clients/detail-footer";
import { ROW_COLUMNS, WANTED_ROW } from "@/components/clients/packages-tab";
import { StatusText } from "@/components/clients/status-text";
import { soldByRow } from "@/components/sales/processed-by";
import {
  buttonStyles,
  Cell,
  ColumnHead,
  DataTable,
  Dialog,
  EmptyState,
  FactRows,
  LIST_TOP,
  NARROW,
  Pagination,
  PRESSED,
  RowButton,
  RowChevron,
  TableCard,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { isWantedPurchase, withWantedFirst } from "@/lib/attention";
import type { Opened } from "@/lib/customer-page";
import type { ApiPayment, ApiProfile } from "@/lib/customer-profile";
import { formatDate, formatSgd } from "@/lib/formatters";
import { paymentStatus } from "@/lib/refund-copy";
import { cn } from "@/lib/utils";

const COLUMNS = `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,2.2fr)_minmax(6rem,1.2fr)_minmax(8.5rem,1.3fr)_minmax(5.5rem,0.8fr)_1rem]`;

const purchaseOf = (p: ApiPayment) => p.sale_refund?.purchase_id ?? null;
const amountOf = (p: ApiPayment) => formatSgd(Number(p.amount_sgd), { cents: true });

/**
 * Money paid here, online or taken by the studio itself. Packages that carry no
 * payment (a gift, or one brought over from another system) say what was paid on
 * their own row, so this list being empty is not "never paid".
 */
export function PaymentsTab({
  profile,
  onOpen,
  wanted,
}: {
  profile: ApiProfile;
  onOpen: (o: Opened) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const { payments } = profile;
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(payments, wanted, purchaseOf));
  if (payments.length === 0) {
    return (
      <div className="pt-3 md:pt-4">
        <EmptyState title="No payments. Imported and gifted packages are under Packages." />
      </div>
    );
  }
  return (
    <div className="space-y-3 pt-3 md:pt-4">
      {payments.length >= LISTED_AT_MOST && <p className="text-sm text-muted">{CUT_SHORT}</p>}
      <TableCard>
        <div ref={top} className={LIST_TOP} />
        <DataTable label="Payments">
          <TableHead columns={COLUMNS}>
            <ColumnHead>Item</ColumnHead>
            <ColumnHead>Date</ColumnHead>
            <ColumnHead>Status</ColumnHead>
            <ColumnHead end>Amount</ColumnHead>
            <RowChevron hidden />
          </TableHead>
          {visible.map((p) => {
            const status = <StatusText status={paymentStatus(p)} />;
            const date = formatDate(timezone, p.created_at, "d MMM yyyy");
            return (
              <TableRow
                key={p.id}
                id={p.sale_refund ? `purchase-${p.sale_refund.purchase_id}` : undefined}
                columns={COLUMNS}
                className={cn(PRESSED, isWantedPurchase(purchaseOf(p), wanted) && WANTED_ROW)}
              >
                <Cell>
                  <RowButton onClick={() => onOpen({ kind: "payment", id: p.id })}>{p.item_name}</RowButton>
                  <p className={cn(NARROW, "text-xs text-muted")}>{date}</p>
                </Cell>
                <Cell className={WIDE}>{date}</Cell>
                <Cell className={WIDE}>{status}</Cell>
                <Cell end className="max-md:font-semibold @[640px]:font-normal">
                  {amountOf(p)}
                  <div className={cn(NARROW, "text-xs font-normal text-muted")}>{status}</div>
                </Cell>
                <RowChevron />
              </TableRow>
            );
          })}
        </DataTable>
        <Pagination {...pagination} noun="payments" />
      </TableCard>
    </div>
  );
}

/** One payment in full, with its receipt and, for a sale that nothing else on the page stands for, its Refund. */
export function PaymentDialog({
  payment: p,
  onRefund,
  onSoldByChanged,
  onClose,
}: {
  payment: ApiPayment;
  /** Left out for staff who may not refund. */
  onRefund?: (p: ApiPayment) => void;
  onSoldByChanged?: () => void;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const day = (iso: string) => formatDate(timezone, iso, "d MMM yyyy");
  const receipt = buttonStyles({ variant: "primary" });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={p.item_name}>
      <FactRows
        rows={[
          { label: "Amount", value: amountOf(p) },
          { label: "Date", value: day(p.created_at) },
          {
            label: "Status",
            value: <StatusText status={paymentStatus(p)} />,
            note: !p.refunded_at && p.part_refunded_sgd && `S$${p.part_refunded_sgd} went back to them`,
          },
          p.refunded_at && { label: p.gift ? "Taken back" : "Refunded", value: day(p.refunded_at) },
          soldByRow(p.processed_by, p.item_name, onSoldByChanged),
        ]}
      />
      <DetailFooter
        onClose={onClose}
        danger={
          onRefund &&
          p.sale_refund && (
            <DangerAction onClick={() => onRefund(p)}>{p.gift ? "Take back gift…" : "Refund purchase…"}</DangerAction>
          )
        }
      >
        {p.receipt_id ? (
          <Link href={`/admin/receipts/${p.receipt_id}`} className={receipt}>
            View receipt
          </Link>
        ) : (
          // No Receipt yet (a part-paid sale): the provider's record of this
          // one charge is all there is.
          p.receipt_url && (
            <a href={p.receipt_url} target="_blank" rel="noopener noreferrer" className={receipt}>
              Card receipt
            </a>
          )
        )}
      </DetailFooter>
    </Dialog>
  );
}
