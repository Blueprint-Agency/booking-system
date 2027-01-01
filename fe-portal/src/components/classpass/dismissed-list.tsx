"use client";
import { Fragment, useEffect, useState } from "react";
import {
  ActionsHead,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  DEFAULT_PAGE_SIZE,
  EmptyState,
  LoadFailure,
  NARROW,
  Pagination,
  PRESSED,
  RowAction,
  RowActions,
  RowDetails,
  RowToggle,
  TableCard,
  TableHead,
  TableRow,
  WIDE,
} from "@/components/ui";
import type { Api } from "@/lib/api";
import { formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { displayName } from "@/lib/person-name";
import {
  listDismissedClassPassReview,
  reviewWhatLine,
  type DismissedClassPassReviewItem,
  type DismissedClassPassReviewPage,
} from "@/lib/classpass-review";
import { cn } from "@/lib/utils";
import { ReviewDetails, ReviewWhat } from "./review-details";

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1fr)_7rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.1fr)_10rem]";

/**
 * The review items an Admin dismissed at this location, latest first, each with
 * Restore. One the member has since cancelled on ClassPass says so and has none.
 * Paged by the server: dismissed items only ever add up.
 */
export function DismissedReview({
  api,
  locationId,
  revision,
  isBusy,
  onRestore,
}: {
  api: Api;
  locationId: string | undefined;
  /** Changes whenever the review list has been read again: something may have been dismissed or restored. */
  revision: unknown;
  isBusy: (id: string) => boolean;
  onRestore: (id: string) => void;
}) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [data, setData] = useState<DismissedClassPassReviewPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    listDismissedClassPassReview(api, { locationId, page, pageSize }).then(
      (found) => {
        if (cancelled) return;
        const last = Math.max(1, Math.ceil(found.total / pageSize));
        // The last one on the last page was restored: the page before it is the last now.
        if (page > last) return setPage(last);
        setData(found);
        setFailed(false);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, locationId, page, pageSize, revision, attempt]);

  if (failed) {
    return (
      <TableCard>
        <LoadFailure what="the dismissed bookings" onRetry={() => setAttempt((n) => n + 1)} />
      </TableCard>
    );
  }
  if (data === null) return <ContentLoading label="Loading the dismissed bookings" className="min-h-28" />;
  if (data.total === 0) return <EmptyState title="Nothing dismissed." />;
  const loading = data.page !== page || data.page_size !== pageSize;
  return (
    <TableCard>
      <div className={cn("transition-opacity", loading && "opacity-60")}>
        <DataTable label="Dismissed bookings">
          <TableHead columns={COLUMNS}>
            <ColumnHead>Customer</ColumnHead>
            <ColumnHead>Booking</ColumnHead>
            <ColumnHead>Dismissed</ColumnHead>
            <ActionsHead />
          </TableHead>
          {data.items.map((item) => (
            <DismissedRow key={item.id} item={item} busy={isBusy(item.id)} onRestore={() => onRestore(item.id)} />
          ))}
        </DataTable>
        <Pagination
          page={page}
          pageSize={pageSize}
          total={data.total}
          loading={loading}
          onPageChange={setPage}
          onPageSizeChange={(n) => {
            setPageSize(n);
            setPage(1);
          }}
          noun="dismissed bookings"
        />
      </div>
    </TableCard>
  );
}

function DismissedRow({
  item,
  busy,
  onRestore,
}: {
  item: DismissedClassPassReviewItem;
  busy: boolean;
  onRestore: () => void;
}) {
  const timezone = useStudioZone();
  const [open, setOpen] = useState(false);
  const who = item.member_name ? displayName(item.member_name) : (item.member_email ?? "Unknown member");
  const what = reviewWhatLine(item, (iso) => formatDateTime(timezone, iso));
  const when = item.resolved_at && formatDateTime(timezone, item.resolved_at);
  const by = item.dismissed_by && `by ${item.dismissed_by}`;
  const details = `classpass-dismissed-${item.id}-details`;
  return (
    <Fragment>
      <TableRow columns={COLUMNS} className={cn(PRESSED, open && "bg-paper")}>
        <Cell className="col-span-full @[640px]:col-span-1">
          <RowToggle open={open} onToggle={() => setOpen(!open)} controls={details}>
            {who}
          </RowToggle>
          <div className={cn(NARROW, "pl-[22px] text-xs text-muted")}>
            {what && <p>{what}</p>}
            <p>{["Dismissed", by, when].filter(Boolean).join(" ")}</p>
          </div>
        </Cell>
        <Cell className={WIDE}>
          <ReviewWhat item={item} />
        </Cell>
        <Cell className={WIDE}>
          {when ?? "–"}
          {by && <p className="text-xs text-muted">{by.replace(/^by/, "By")}</p>}
        </Cell>
        {item.cancelled_on_classpass ? (
          <Cell className="col-span-full pl-[22px] text-xs text-muted @[640px]:col-span-1 @[640px]:pl-0 @[640px]:text-right">
            Cancelled on ClassPass
          </Cell>
        ) : (
          <RowActions>
            <RowAction disabled={busy} onClick={onRestore} aria-label={`Restore ${who}’s booking`}>
              Restore
            </RowAction>
          </RowActions>
        )}
      </TableRow>
      {open && (
        <RowDetails id={details}>
          <ReviewDetails item={item} />
        </RowDetails>
      )}
    </Fragment>
  );
}
