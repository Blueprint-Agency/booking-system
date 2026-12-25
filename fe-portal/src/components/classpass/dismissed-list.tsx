"use client";
import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge, Button, DEFAULT_PAGE_SIZE, LoadFailure, Pagination } from "@/components/ui";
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
import { DetailsToggle, ReviewDetails } from "./review-details";

/**
 * The review items an Admin dismissed at this location, latest first, each with
 * Restore. One the member has since cancelled on ClassPass says so and has none.
 * Paged by the server: dismissed items only ever add up.
 */
export function DismissedReview({
  api,
  locationId,
  revision,
  busy,
  onRestore,
}: {
  api: Api;
  locationId: string | undefined;
  /** Changes whenever the review list has been read again: something may have been dismissed or restored. */
  revision: unknown;
  busy: boolean;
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
    return <LoadFailure what="the dismissed bookings" variant="inline" onRetry={() => setAttempt((n) => n + 1)} />;
  }
  if (data === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading…
      </div>
    );
  }
  if (data.total === 0) {
    return (
      <p className="rounded-xl border border-border bg-card px-4 py-5 text-sm text-muted shadow-soft">
        Nothing dismissed. Bookings you dismiss are kept here, so you can restore them.
      </p>
    );
  }
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
      <ul className="divide-y divide-border">
        {data.items.map((item) => (
          <DismissedRow key={item.id} item={item} busy={busy} onRestore={() => onRestore(item.id)} />
        ))}
      </ul>
      <Pagination
        page={page}
        pageSize={pageSize}
        total={data.total}
        loading={data.page !== page || data.page_size !== pageSize}
        onPageChange={setPage}
        onPageSizeChange={(n) => {
          setPageSize(n);
          setPage(1);
        }}
        noun="dismissed bookings"
      />
    </div>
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
  return (
    <li className="px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-ink">{who}</p>
          {what && <p className="text-sm text-muted">{what}</p>}
          <p className="text-xs text-muted">
            Dismissed{item.dismissed_by && ` by ${item.dismissed_by}`}
            {item.resolved_at && ` · ${formatDateTime(timezone, item.resolved_at)}`}
          </p>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {item.cancelled_on_classpass ? (
            <Badge tone="neutral">Cancelled on ClassPass</Badge>
          ) : (
            <Button size="sm" variant="secondary" disabled={busy} onClick={onRestore} aria-label={`Restore ${who}’s booking`}>
              Restore
            </Button>
          )}
          <DetailsToggle open={open} onToggle={() => setOpen(!open)} />
        </div>
      </div>
      {open && <ReviewDetails item={item} />}
    </li>
  );
}
