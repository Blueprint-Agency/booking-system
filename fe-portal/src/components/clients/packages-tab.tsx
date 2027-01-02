"use client";
import { useStudioZone } from "@/components/brand/brand-provider";
import { StatusText } from "@/components/clients/status-text";
import {
  Cell,
  ColumnHead,
  DataTable,
  EmptyState,
  LIST_TOP,
  NARROW,
  Pagination,
  PRESSED,
  RowButton,
  RowChevron,
  Segments,
  TableCard,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import { isWantedPurchase, withWantedFirst } from "@/lib/attention";
import type { Opened, PackagesShown } from "@/lib/customer-page";
import {
  packageAlerts,
  packageKinds,
  pastReason,
  workshopKind,
  workshopStates,
  type ApiPackage,
  type ApiProfile,
  type ApiWorkshopPurchase,
} from "@/lib/customer-profile";
import { formatDate, formatSgd } from "@/lib/formatters";
import { packageFields, runningLow } from "@/lib/package-fields";
import { STATUS } from "@/lib/status";
import { cn } from "@/lib/utils";
import { workshopPlaceKey } from "@/lib/workshop-places";

/** The purchase a bell link named. Inside the row, where a ring outside it would sit on its neighbours. */
export const WANTED_ROW = "ring-2 ring-inset ring-accent";
/** A pressed row: its name, its figure and its chevron, then columns where there is room. */
export const ROW_COLUMNS = "grid-cols-[minmax(0,1fr)_auto_1rem] items-center";

const COLUMNS = {
  current: `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,2.2fr)_minmax(7.5rem,1.3fr)_minmax(6rem,1.1fr)_minmax(6rem,1.1fr)_minmax(5.5rem,0.8fr)_1rem]`,
  past: `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,2.2fr)_minmax(7.5rem,1.3fr)_minmax(6rem,1.1fr)_minmax(5rem,0.8fr)_minmax(5.5rem,0.8fr)_1rem] @[900px]:grid-cols-[minmax(0,2.2fr)_minmax(7.5rem,1.3fr)_minmax(6rem,1.1fr)_minmax(5rem,1fr)_minmax(6rem,1.1fr)_minmax(5.5rem,0.8fr)_1rem]`,
  workshops: `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,2.2fr)_minmax(6rem,1.3fr)_minmax(6rem,1.1fr)_minmax(5.5rem,0.8fr)_1rem]`,
};

/** What they have bought: packages they can use, those they no longer can, and workshop places. */
export function PackagesTab({
  profile,
  shown,
  onShow,
  onOpen,
  wanted,
}: {
  profile: ApiProfile;
  shown: PackagesShown;
  onShow: (shown: PackagesShown) => void;
  onOpen: (o: Opened) => void;
  wanted: string | null;
}) {
  const { packages, past_packages: past, workshop_purchases: workshops } = profile;
  if (packages.length + past.length + workshops.length === 0) {
    return (
      <div className="pt-3 md:pt-4">
        <EmptyState title="No packages yet." />
      </div>
    );
  }
  return (
    <div className="space-y-3 pt-3 md:pt-4">
      <Segments
        label="Show"
        value={shown}
        onChange={onShow}
        options={[
          { value: "current", label: "Current", count: packages.length },
          { value: "past", label: "Past", count: past.length },
          // Most customers have none, and one that has lost its last still shows what was asked for.
          ...(workshops.length > 0 || shown === "workshops"
            ? [{ value: "workshops" as const, label: "Workshops", count: workshops.length }]
            : []),
        ]}
      />
      <TableCard>
        {shown === "workshops" ? (
          <WorkshopRows key="workshops" places={workshops} onOpen={onOpen} wanted={wanted} />
        ) : (
          <PackageRows key={shown} list={shown === "past" ? past : packages} past={shown === "past"} onOpen={onOpen} wanted={wanted} />
        )}
      </TableCard>
    </div>
  );
}

function PackageRows({
  list,
  past,
  onOpen,
  wanted,
}: {
  list: ApiPackage[];
  past: boolean;
  onOpen: (o: Opened) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(list, wanted, (p) => p.purchase_id));
  const columns = COLUMNS[past ? "past" : "current"];
  const label = past ? "Past packages" : "Current packages";
  if (list.length === 0) return <EmptyState bare title={past ? "No past packages." : "No current packages."} />;
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <DataTable label={label}>
        <TableHead columns={columns}>
          <ColumnHead>Package</ColumnHead>
          <ColumnHead>Left</ColumnHead>
          <ColumnHead>Valid until</ColumnHead>
          {past && <ColumnHead>Status</ColumnHead>}
          <ColumnHead className={cn(past && "hidden @[900px]:flex")}>Bought</ColumnHead>
          <ColumnHead end>Paid</ColumnHead>
          <RowChevron hidden />
        </TableHead>
        {visible.map((p) => {
          const f = packageFields(p, timezone);
          const reason = pastReason(p);
          const word = reason && STATUS[reason].label;
          const kinds = packageKinds(p);
          return (
            <TableRow
              key={p.id}
              id={p.purchase_id ? `purchase-${p.purchase_id}` : undefined}
              columns={columns}
              className={cn(PRESSED, isWantedPurchase(p.purchase_id, wanted) && WANTED_ROW)}
            >
              <Cell>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <RowButton onClick={() => onOpen({ kind: "package", id: p.id })}>{p.package_name}</RowButton>
                  {packageAlerts(p).map((s) => (
                    <StatusText key={s} status={s} />
                  ))}
                </span>
                <p className={cn(NARROW, "text-xs text-muted")}>
                  {[reason === "expired" ? `${word} ${f.validUntil}` : (word ?? f.until), ...kinds].join(", ")}
                </p>
                {kinds.length > 0 && <p className={cn(WIDE, "text-xs text-muted")}>{kinds.join(", ")}</p>}
              </Cell>
              <Cell
                className={cn(
                  "text-right tabular-nums max-md:font-semibold @[640px]:text-left @[640px]:font-normal",
                  runningLow(p) && "text-warning-ink",
                )}
              >
                {f.left}
              </Cell>
              <Cell className={WIDE}>{f.validUntil}</Cell>
              {past && <Cell className={WIDE}>{word}</Cell>}
              <Cell className={past ? "hidden @[900px]:block" : WIDE}>{f.bought}</Cell>
              <Cell end className={WIDE}>
                {f.paid.amount}
              </Cell>
              <RowChevron />
            </TableRow>
          );
        })}
      </DataTable>
      <Pagination {...pagination} noun={label.toLowerCase()} />
    </>
  );
}

function WorkshopRows({
  places,
  onOpen,
  wanted,
}: {
  places: ApiWorkshopPurchase[];
  onOpen: (o: Opened) => void;
  wanted: string | null;
}) {
  const timezone = useStudioZone();
  const { visible, pagination, top } = useSectionPaged(withWantedFirst(places, wanted, workshopPlaceKey));
  if (places.length === 0) return <EmptyState bare title="No workshops." />;
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <DataTable label="Workshops">
        <TableHead columns={COLUMNS.workshops}>
          <ColumnHead>Workshop</ColumnHead>
          <ColumnHead>Ticket</ColumnHead>
          <ColumnHead>Bought</ColumnHead>
          <ColumnHead end>Paid</ColumnHead>
          <RowChevron hidden />
        </TableHead>
        {visible.map((w) => (
          <TableRow
            key={w.booking_id}
            id={`purchase-${workshopPlaceKey(w)}`}
            columns={COLUMNS.workshops}
            className={cn(PRESSED, isWantedPurchase(workshopPlaceKey(w), wanted) && WANTED_ROW)}
          >
            <Cell>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <RowButton onClick={() => onOpen({ kind: "workshop", id: w.booking_id })}>{w.workshop_name}</RowButton>
                {workshopStates(w).map((s) => (
                  <StatusText key={s} status={s} className="text-xs text-muted" />
                ))}
              </span>
              <p className={cn(NARROW, "text-xs text-muted")}>{[w.tier_name, workshopKind(w)].filter(Boolean).join(", ")}</p>
              {workshopKind(w) && <p className={cn(WIDE, "text-xs text-muted")}>{workshopKind(w)}</p>}
            </Cell>
            <Cell className={WIDE}>{w.tier_name ?? "–"}</Cell>
            <Cell className={WIDE}>{formatDate(timezone, w.purchased_at, "d MMM yyyy")}</Cell>
            <Cell end className="max-md:font-semibold @[640px]:font-normal">
              {formatSgd(Number(w.amount_paid_sgd), { cents: true })}
            </Cell>
            <RowChevron />
          </TableRow>
        ))}
      </DataTable>
      <Pagination {...pagination} noun="workshops" />
    </>
  );
}
