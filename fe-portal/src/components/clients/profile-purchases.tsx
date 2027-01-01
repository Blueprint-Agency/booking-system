"use client";
import type { ReactNode } from "react";
import {
  ActionsHead,
  ActionsMenu,
  Cell,
  ColumnHead,
  DataTable,
  LIST_TOP,
  NARROW,
  Notice,
  Pagination,
  RowAction,
  RowActions,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ProcessedByValue } from "@/components/sales/processed-by";
import { isWantedPurchase, withWantedFirst } from "@/lib/attention";
import {
  STANDING_STATUS,
  type ApiOpenPurchase,
  type ApiPackage,
  type ApiWorkshopPurchase,
} from "@/lib/customer-profile";
import { formatDate, formatSgd } from "@/lib/formatters";
import { packageActions, type PackageAction } from "@/lib/package-actions";
import { packageFields } from "@/lib/package-fields";
import type { ProcessedBy } from "@/lib/processed-by";
import { refundActionLabel, refundProgressStatus, unfinishedRefundSgd } from "@/lib/refund-copy";
import { STATUS, type StatusKey } from "@/lib/status";
import { cn } from "@/lib/utils";
import { workshopPlaceKey } from "@/lib/workshop-places";

/** The purchase a bell link named. Inside the row, where a ring outside it would sit on its neighbours. */
export const WANTED_ROW = "ring-2 ring-inset ring-accent";

const ROOMY = "hidden @[900px]:block";
const NOT_ROOMY = "@[900px]:hidden";

const money = (sgd: string) => formatSgd(Number(sgd), { cents: true });

/** What the lists need to say who conducted each sale, and to change it. */
export interface Processing {
  customerName: string;
  /** Left out for a read-only viewer. */
  onChanged?: () => void;
}

/** One quiet line under what was sold. */
export function ProcessedByLine({ value, what, processing }: { value?: ProcessedBy | null; what: string; processing: Processing }) {
  return (
    value && (
      <div className="flex flex-wrap items-baseline gap-x-1 text-xs text-muted">
        Conducted by
        <ProcessedByValue value={value} what={what} {...processing} />
      </div>
    )
  );
}

/** A name with the state that matters most as its tag. Any other it is in goes in words under it. */
function Named({ name, states, words, children }: { name: string; states: (StatusKey | null | undefined | false)[]; words?: (string | null | undefined | false)[]; children?: ReactNode }) {
  const [first, ...rest] = states.filter((s): s is StatusKey => !!s);
  const line = [...rest.map((s) => STATUS[s].label), ...(words ?? [])].filter(Boolean).join(", ");
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 break-words font-semibold">{name}</span>
        {first && <StatusTag status={first} />}
      </div>
      {line && <p className="text-xs text-muted">{line}</p>}
      {children}
    </>
  );
}

const PACKAGE_COLUMNS =
  "@[640px]:gap-x-3 @[640px]:grid-cols-[minmax(0,1fr)_5.5rem_6rem_7rem_6.5rem] @[900px]:gap-x-4 @[900px]:grid-cols-[minmax(0,1fr)_6rem_6.5rem_3rem_6.5rem_7.5rem_7rem]";

export function PackageList({
  label,
  list,
  processing,
  canEdit,
  onAction,
  onHistory,
  wanted,
  noun,
}: {
  label: string;
  list: ApiPackage[];
  processing: Processing;
  canEdit: boolean;
  onAction: (action: PackageAction, p: ApiPackage) => void;
  onHistory: (p: ApiPackage) => void;
  wanted: string | null;
  noun: string;
}) {
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(list, wanted, (p) => p.purchase_id));
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <DataTable label={label}>
        <TableHead columns={PACKAGE_COLUMNS}>
          <ColumnHead>Package</ColumnHead>
          <ColumnHead>Left</ColumnHead>
          <ColumnHead>Valid until</ColumnHead>
          <ColumnHead end className="hidden @[900px]:flex">
            Used
          </ColumnHead>
          <ColumnHead className="hidden @[900px]:flex">Bought</ColumnHead>
          <ColumnHead end>Paid</ColumnHead>
          <ActionsHead />
        </TableHead>
        {visible.map((p) => (
          <PackageRow
            key={p.id}
            p={p}
            processing={processing}
            canEdit={canEdit}
            onAction={onAction}
            onHistory={onHistory}
            wanted={wanted}
          />
        ))}
      </DataTable>
      <Pagination {...pagination} noun={noun} />
    </>
  );
}

function PackageRow({
  p,
  processing,
  canEdit,
  onAction,
  onHistory,
  wanted,
}: {
  p: ApiPackage;
  processing: Processing;
  canEdit: boolean;
  onAction: (action: PackageAction, p: ApiPackage) => void;
  onHistory: (p: ApiPackage) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const actions = canEdit ? packageActions(p) : [];
  const current = p.standing === "running" || p.standing === "dormant";
  const { about, left, validUntil, used, bought, paid } = packageFields(p, timezone);

  const remaining = p.credits_or_sessions_remaining;
  const total = p.credits_or_sessions_total;
  const share = remaining !== null && total ? Math.max(0, Math.min(1, remaining / total)) : null;

  return (
    <TableRow
      id={p.purchase_id ? `purchase-${p.purchase_id}` : undefined}
      columns={PACKAGE_COLUMNS}
      className={cn("items-start", isWantedPurchase(p.purchase_id, wanted) && WANTED_ROW)}
    >
      <Cell>
        <Named
          name={p.package_name}
          states={[refundProgressStatus(p.refund_progress), p.payment_disputed && "disputed", STANDING_STATUS[p.standing]]}
          words={[
            p.kind === "pt" && "PT",
            (p.is_trial || p.kind === "trial") && "Trial",
            // Said here, because S$0.00 under Paid reads as a full discount
            // otherwise, and this one was a gift.
            p.complimentary && "Gift",
            // A sentence of its own elsewhere; after "PT", the rest of one.
            p.kind === "pt" && about ? about[0].toLowerCase() + about.slice(1) : about,
          ]}
        >
          <div className={cn(NARROW, "text-xs text-muted")}>
            <p>{p.expires_at ? `Valid until ${validUntil}` : validUntil}</p>
            <p>{["Paid " + paid.amount, ...paid.notes].join(", ")}</p>
          </div>
          <p className={cn(NOT_ROOMY, "text-xs text-muted")}>
            Bought {bought}, used {used}
          </p>
          <ProcessedByLine value={p.processed_by} what={p.package_name} processing={processing} />
        </Named>
      </Cell>

      <Cell className="text-right tabular-nums @[640px]:text-left">
        <span className="font-semibold">{left.value}</span>
        {left.total !== null && <span className="text-muted"> / {left.total}</span>}
        {left.unit && <p className="text-xs text-muted">{left.unit}</p>}
        {share !== null && (
          <div className="ml-auto mt-1 h-1.5 w-20 max-w-full overflow-hidden rounded-full bg-warm @[640px]:ml-0">
            <div
              className={cn(
                "h-full rounded-full",
                !current ? "bg-muted/40" : remaining !== null && remaining <= 1 ? "bg-warning" : "bg-accent",
              )}
              style={{ width: `${share * 100}%` }}
            />
          </div>
        )}
      </Cell>
      <Cell className={cn(WIDE, "tabular-nums")}>{validUntil}</Cell>
      <Cell end className={ROOMY}>
        {used}
      </Cell>
      <Cell className={cn(ROOMY, "tabular-nums")}>{bought}</Cell>
      <Cell end className={WIDE}>
        {paid.amount}
        {paid.notes.map((note) => (
          <p key={note} className="text-xs text-muted">
            {note}
          </p>
        ))}
      </Cell>

      {/* The menu at the row's right edge at every width, so it opens onto the screen. */}
      <Cell className="col-span-full -ml-3 mt-1 @[640px]:col-span-1 @[640px]:-my-1.5 @[640px]:-mr-3 @[640px]:ml-0">
        <div className="flex items-center justify-between @[640px]:justify-end">
          <RowAction aria-label={`History: credits of ${p.package_name}`} onClick={() => onHistory(p)}>
            History
          </RowAction>
          {actions.length > 0 && (
            <ActionsMenu
              label={`Actions for ${p.package_name}`}
              triggerClassName="md:h-8 md:w-8"
              actions={actions.map((a) => ({
                key: a.action,
                label: a.label,
                danger: a.action === "refund" || a.action === "remove",
                onSelect: () => onAction(a.action, p),
              }))}
            />
          )}
        </div>
      </Cell>
    </TableRow>
  );
}

const OPEN_COLUMNS = {
  edit: "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_7rem_8.5rem]",
  read: "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_7rem]",
};

export function OpenPurchaseList({
  purchases,
  canEdit,
  onRefund,
  wanted,
}: {
  purchases: ApiOpenPurchase[];
  canEdit: boolean;
  onRefund: (p: ApiOpenPurchase) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(purchases, wanted));
  const columns = OPEN_COLUMNS[canEdit ? "edit" : "read"];
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <Notice tone="amber" className="mb-3">
        These have given nothing yet: no plan, no credits, no place held. Don’t check this customer in against one.
      </Notice>
      <TableCard>
        <DataTable label="Partial payments">
          <TableHead columns={columns}>
            <ColumnHead>Item</ColumnHead>
            <ColumnHead>Paid so far</ColumnHead>
            <ColumnHead end>Outstanding</ColumnHead>
            {canEdit && <ActionsHead />}
          </TableHead>
          {visible.map((p) => {
            const paid = `${money(p.paid_sgd)} of ${money(p.total_sgd)}`;
            const since = p.part_paid_at && `since ${formatDate(timezone, p.part_paid_at, "d MMM yyyy")}`;
            return (
              <TableRow
                key={p.id}
                id={`purchase-${p.id}`}
                columns={columns}
                className={cn("items-start", isWantedPurchase(p.id, wanted) && WANTED_ROW)}
              >
                <Cell>
                  <Named name={p.item_name} states={[refundProgressStatus(p.refund_progress)]}>
                    <p className={cn(NARROW, "text-xs text-muted")}>{["Paid " + paid, since].filter(Boolean).join(", ")}</p>
                  </Named>
                </Cell>
                <Cell className={cn(WIDE, "tabular-nums")}>
                  {paid}
                  {since && <p className="text-xs text-muted">{since}</p>}
                </Cell>
                <Cell end className="font-semibold">
                  {money(p.outstanding_sgd)}
                  <p className={cn(NARROW, "text-xs font-normal text-muted")}>Outstanding</p>
                </Cell>
                {/* The money's only way out. Nothing was delivered, so there
                    is no plan to void and no booking to cancel — the refund closes
                    the purchase and that is all it does. */}
                {canEdit && p.refund_progress !== "processing" && (
                  <RowActions>
                    <RowAction danger onClick={() => onRefund(p)} aria-label={`Refund ${money(unfinishedRefundSgd(p))} for ${p.item_name}`}>
                      Refund {money(unfinishedRefundSgd(p))}
                    </RowAction>
                  </RowActions>
                )}
              </TableRow>
            );
          })}
        </DataTable>
        <Pagination {...pagination} noun="purchases" />
      </TableCard>
    </>
  );
}

const WORKSHOP_COLUMNS = {
  edit: "@[640px]:grid-cols-[minmax(0,1fr)_7.5rem_10rem]",
  read: "@[640px]:grid-cols-[minmax(0,1fr)_7.5rem]",
};

export function WorkshopPurchaseList({
  purchases,
  processing,
  canEdit,
  onRefund,
  wanted,
}: {
  purchases: ApiWorkshopPurchase[];
  processing: Processing;
  canEdit: boolean;
  onRefund: (w: ApiWorkshopPurchase) => void;
  wanted: string | null;
}) {
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(purchases, wanted, workshopPlaceKey));
  const refundable = (w: ApiWorkshopPurchase) => canEdit && w.refundable && w.refund_progress !== "processing";
  // With nothing to refund on any page, no column is kept for it.
  const acts = purchases.some(refundable);
  const columns = WORKSHOP_COLUMNS[acts ? "edit" : "read"];
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <TableCard>
        <DataTable label="Workshop purchases">
          <TableHead columns={columns}>
            <ColumnHead>Workshop</ColumnHead>
            <ColumnHead end>Paid</ColumnHead>
            {acts && <ActionsHead />}
          </TableHead>
          {visible.map((w) => {
            const off = Number(w.list_price_sgd) - Number(w.amount_paid_sgd);
            return (
              <TableRow
                key={w.booking_id}
                id={`purchase-${workshopPlaceKey(w)}`}
                columns={columns}
                className={cn("items-start", isWantedPurchase(workshopPlaceKey(w), wanted) && WANTED_ROW)}
              >
                <Cell>
                  <Named
                    name={w.workshop_name}
                    states={[
                      refundProgressStatus(w.refund_progress),
                      w.cancelled && w.refund_progress === "none" && "notRefunded",
                      w.refunded && "refunded",
                    ]}
                    words={[w.tier_name, w.gift && "Gift"]}
                  >
                    <ProcessedByLine value={w.processed_by} what={w.workshop_name} processing={processing} />
                    {/* A notice and never a gate, as on the package's refund (§14). */}
                    {w.refundable && w.refund_notice && <p className="text-xs text-warning-ink">{w.refund_notice}</p>}
                  </Named>
                </Cell>
                <Cell end>
                  <span className="font-semibold">{money(w.amount_paid_sgd)}</span>
                  <p className="text-xs text-muted">List {money(w.list_price_sgd)}</p>
                  {!w.gift && off > 0 && <p className="text-xs text-muted">{formatSgd(off, { cents: true })} off</p>}
                </Cell>
                {refundable(w) && (
                  <RowActions>
                    <RowAction danger onClick={() => onRefund(w)}>
                      {refundActionLabel(w)}
                    </RowAction>
                  </RowActions>
                )}
              </TableRow>
            );
          })}
        </DataTable>
        <Pagination {...pagination} noun="workshop purchases" />
      </TableCard>
    </>
  );
}
