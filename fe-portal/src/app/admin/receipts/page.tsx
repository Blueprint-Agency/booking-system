"use client";
import { Link } from "@/components/ui/link";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  Cell,
  ColumnHead,
  DataTable,
  FilterBar,
  FilterSelect,
  ListCount,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  PeriodControl,
  SearchField,
  TableCard,
  TableHead,
  TableRow,
  WIDE,
} from "@/components/ui";
import { ReceiptStatusBadge } from "@/components/receipts/receipt-status-badge";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { downloadFile } from "@/lib/download";
import { getPortalToken } from "@/lib/portal-auth";
import { formatDate } from "@/lib/formatters";
import {
  RECEIPT_KINDS,
  readReceiptsState,
  receiptAmount,
  receiptKindLabel,
  receiptsExportPath,
  receiptsQuery,
  receiptsSearch,
  type ReceiptKind,
  type ReceiptListRow,
  type ReceiptsPage,
  type ReceiptsState,
  type ReceiptStatus,
} from "@/lib/receipts";
import { cn } from "@/lib/utils";

const COLUMNS =
  "@[640px]:grid-cols-[5.5rem_5.5rem_minmax(0,1.1fr)_minmax(0,1fr)_5rem_6rem] @[900px]:grid-cols-[6.5rem_7rem_minmax(0,1.3fr)_minmax(0,1.3fr)_6rem_7rem]";

const KIND_OPTIONS = [
  { value: "all", label: "Any kind" },
  ...RECEIPT_KINDS.map((k) => ({ value: k, label: receiptKindLabel(k) })),
];
const STATUS_OPTIONS = [
  { value: "all", label: "Any status" },
  { value: "issued", label: "Issued" },
  { value: "refunded", label: "Refunded" },
];

/**
 * Every Receipt in the studio, newest first: searched by receipt
 * number, member name or email, and narrowed by day, kind and status. Each row
 * opens the Receipt as the member sees it. Admins only; the backend refuses an
 * instructor every receipt route.
 */
export default function ReceiptsPageRoute() {
  // `useSearchParams` needs a Suspense boundary above it.
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading receipts…
        </div>
      }
    >
      <ReceiptsList />
    </Suspense>
  );
}

function ReceiptsList() {
  const { api } = useWorkspace();
  const searchParams = useSearchParams();
  // Read once: afterwards the list owns its position and writes it back.
  const [state, setState] = useState<ReceiptsState>(() => readReceiptsState(searchParams.toString()));
  const [result, setResult] = useState<ReceiptsPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped by Retry, to ask for the same list again.
  const [attempt, setAttempt] = useState(0);
  // The list as asked for, and the attempt: what the shown result or error answers.
  const asked = `${JSON.stringify(state)}#${attempt}`;
  const [answered, setAnswered] = useState<string | null>(null);
  const loading = answered !== asked;

  // Anything but a page move starts again at page one.
  const update = useCallback((patch: Partial<ReceiptsState>) => {
    setState((s) => ({ ...s, ...patch, page: patch.page ?? 1 }));
  }, []);

  useEffect(() => {
    const qs = receiptsSearch(state);
    window.history.replaceState(null, "", qs || window.location.pathname);
  }, [state]);

  // As typed, spaces and all: the field shows it, and the request trims it.
  const search = useCallback((q: string) => update({ q }), [update]);

  // Only the newest request may paint: a newer one cancels the one before.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    api.get<ReceiptsPage>("/portal/admin/receipts", receiptsQuery(state)).then(
      (res) => {
        if (cancelled) return;
        setResult(res);
        setError(null);
        setAnswered(asked);
      },
      (err) => {
        if (cancelled) return;
        setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
        setAnswered(asked);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, state, asked]);

  const rows = result?.receipts ?? [];
  const total = result?.total ?? 0;
  const filters = (state.kind !== "all" ? 1 : 0) + (state.status !== "all" ? 1 : 0);
  const filtered = Boolean(state.q.trim() || state.from || state.to || filters);
  const clear = () => update({ q: "", from: "", to: "", kind: "all", status: "all" });

  // Every Receipt the search and filters keep, every page of them, for the
  // bookkeeper. Fetched with the staff session, as the PDF is.
  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadFile(getPortalToken, receiptsExportPath(state), {
        fallbackName: "receipts.csv",
        failure: "The receipts could not be exported.",
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The receipts could not be exported.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div>
      <PageHeader title="Receipts" />

      <div className="mb-2.5 flex flex-wrap items-center gap-2.5">
        <PeriodControl
          value={state.from && state.to ? { from: state.from, to: state.to } : null}
          onChange={(r) => update({ from: r?.from ?? "", to: r?.to ?? "" })}
        />
        <Button
          type="button"
          variant="secondary"
          className="w-full md:ml-auto md:w-auto"
          disabled={exporting || total === 0}
          onClick={() => void exportCsv()}
        >
          {exporting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          Export CSV
        </Button>
      </div>
      <FilterBar
        on={filters}
        search={
          <SearchField label="Search receipts" placeholder="Search number, name or email" value={state.q} onSearch={search} />
        }
      >
        <FilterSelect
          label="Kind"
          rest="all"
          value={state.kind}
          onChange={(kind) => update({ kind: kind as ReceiptKind | "all" })}
          options={KIND_OPTIONS}
        />
        <FilterSelect
          label="Status"
          rest="all"
          value={state.status}
          onChange={(status) => update({ status: status as ReceiptStatus | "all" })}
          options={STATUS_OPTIONS}
        />
      </FilterBar>
      <div className="my-2">
        <ListCount onClear={filtered ? clear : undefined}>
          {result && (!error || loading) && <span>{total === 1 ? "1 receipt" : `${total.toLocaleString()} receipts`}</span>}
        </ListCount>
      </div>

      <TableCard>
        {loading && !result ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading receipts…
          </div>
        ) : error && !loading ? (
          <LoadFailure what="the receipts" onRetry={() => setAttempt((n) => n + 1)} className="py-12" />
        ) : (
          <div className={cn("transition-opacity", loading && "opacity-60")}>
            {rows.length === 0 ? (
              <p className="px-6 py-10 text-center text-sm text-muted">
                {total > 0 ? "Nothing on this page." : filtered ? "Nothing matches these filters." : "No receipts yet."}
              </p>
            ) : (
              <DataTable label="Receipts">
                <TableHead columns={COLUMNS}>
                  <ColumnHead>Date</ColumnHead>
                  <ColumnHead>Receipt</ColumnHead>
                  <ColumnHead>Customer</ColumnHead>
                  <ColumnHead>Item</ColumnHead>
                  <ColumnHead>Status</ColumnHead>
                  <ColumnHead end>Amount</ColumnHead>
                </TableHead>
                {rows.map((r) => (
                  <ReceiptRow key={r.id} receipt={r} />
                ))}
              </DataTable>
            )}
            <Pagination
              page={state.page}
              pageSize={state.pageSize}
              total={total}
              loading={loading}
              noun="receipts"
              onPageChange={(n) => update({ page: n })}
              onPageSizeChange={(n) => update({ pageSize: n })}
            />
          </div>
        )}
      </TableCard>
    </div>
  );
}

function ReceiptRow({ receipt: r }: { receipt: ReceiptListRow }) {
  const timezone = useStudioZone();
  const href = `/admin/receipts/${r.id}`;
  const day = formatDate(timezone, r.issued_at, "d MMM yyyy");
  const kind = receiptKindLabel(r.kind);
  return (
    <TableRow columns={COLUMNS} className="relative items-start hover:bg-paper">
      <Cell className={cn(WIDE, "text-muted")}>{day}</Cell>
      <Cell className={WIDE}>
        <Link href={href} className="tap-area rounded-sm font-semibold tabular-nums text-accent hover:underline">
          {r.number}
        </Link>
      </Cell>
      <Cell>
        <p className="font-semibold">{r.buyer_name ?? "Deleted member"}</p>
        {r.buyer_email && <p className="text-xs text-muted">{r.buyer_email}</p>}
        <div className={cn(NARROW, "text-xs text-muted")}>
          <p>{r.item}</p>
          <p>
            {/* The whole row opens it. */}
            <Link href={href} className="font-semibold tabular-nums text-accent after:absolute after:inset-0">
              {r.number}
            </Link>
            , {kind}, {day}
            {r.status === "refunded" && <span className="text-error">, refunded</span>}
          </p>
        </div>
      </Cell>
      <Cell className={WIDE}>
        {r.item}
        <p className="text-xs text-muted">{kind}</p>
      </Cell>
      <Cell className={WIDE}>
        <ReceiptStatusBadge status={r.status} />
      </Cell>
      <Cell end className="font-semibold">
        {receiptAmount(r.total_sgd)}
      </Cell>
    </TableRow>
  );
}
