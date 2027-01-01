"use client";

/**
 * Finance's third tab: every transaction in the period, under the day it
 * happened. A row opens a panel with the rest of it.
 *
 * Two things it must never do, both easy to do by accident:
 *
 *   1. Total anything. In and Out come from the backend and cover every filtered
 *      row; the list is paged, and a page's total would quietly answer a
 *      different question than the one asked.
 *   2. Decide which rows are editable. `row.editable` says so. A purchase or a
 *      refund is the payment provider's record, and is only ever read here.
 */
import { useCallback, useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ProcessedByValue, useProcessors } from "@/components/sales/processed-by";
import {
  Badge,
  Button,
  DEFAULT_PAGE_SIZE,
  Dialog,
  EmptyState,
  Input,
  Label,
  LoadFailure,
  namedOptions,
  Pagination,
  SelectMenu,
  type SelectMenuOption,
} from "@/components/ui";
import { fetchActiveLocations, type CatalogLocation } from "@/lib/catalog";
import { answeredElsewhere, loadError, type LoadError } from "@/lib/failed-read";
import {
  FINANCE_TYPE_LABEL,
  FINANCE_TYPES,
  METHOD_CATEGORIES,
  METHOD_CATEGORY_LABEL,
  NO_ENTITY_LABEL,
  UNATTRIBUTED,
  fetchFinance,
  type FinanceFilters,
  type FinanceResponse,
  type FinanceRow,
  type LedgerSide,
} from "@/lib/finance";
import { amountOf, byDay, cameBack, plural, readOnlyNote, rowKey,signedSgd, whatFor } from "@/lib/finance-view";
import { formatDate, formatDateTime, formatPlainDay, formatSgd } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { fetchSaleDetails, processorFilterOptions, type ProcessedBy, type SaleDetails } from "@/lib/processed-by";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { PayHistory } from "./pay-row";
import { Segments } from "./segments";
import { CARD } from "./summary";

/** What narrows this tab alone. The period and the Entity are the whole page's. */
export interface LedgerNarrowing {
  side: LedgerSide | "";
  q: string;
  type: string;
  location: string;
  method: string;
  processedBy: string;
}
export const NOTHING_NARROWED: LedgerNarrowing = { side: "", q: "", type: "", location: "", method: "", processedBy: "" };

const SIDES: { value: LedgerSide | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "sales", label: "Sales" },
  { value: "refunds", label: "Refunds" },
  { value: "pay", label: "Instructor pay" },
];

/** Wait this long after the last keystroke before reading the period again. */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * The search box. It holds what is being typed and hands it on once the typing
 * stops or the box is left, so a name is one read of the whole period, not one a
 * letter. Until then `onWaiting` says the list is not yet what the box says, and
 * the page keeps Export shut.
 */
function Search({ q, onSearch, onWaiting }: { q: string; onSearch: (q: string) => void; onWaiting: (waiting: boolean) => void }) {
  const [typed, setTyped] = useState(q);
  useEffect(() => {
    if (typed === q) return;
    const t = setTimeout(() => onSearch(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [typed, q, onSearch]);
  return (
    <Input
      type="search"
      aria-label="Search transactions"
      placeholder="Search a customer, instructor or package"
      value={typed}
      onChange={(e) => {
        setTyped(e.target.value);
        onWaiting(e.target.value !== q);
      }}
      onBlur={() => onSearch(typed)}
      className="min-w-0 flex-[1_1_16rem]"
    />
  );
}

export function Transactions({
  filters,
  narrowing,
  onNarrow,
  onSearchWaiting,
  onRows,
  onEditPay,
}: {
  /** The page's period and Entity with this tab's narrowing: what is read, and what Export exports. */
  filters: FinanceFilters;
  narrowing: LedgerNarrowing;
  onNarrow: Dispatch<SetStateAction<LedgerNarrowing>>;
  onSearchWaiting: (waiting: boolean) => void;
  /** How many rows are listed; null while there is no answer. */
  onRows: (n: number | null) => void;
  /** Opens this row's box on Instructor pay. */
  onEditPay: (row: FinanceRow) => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [data, setData] = useState<FinanceResponse | null>(null);
  const [error, setError] = useState<LoadError | null>(null);
  const [opened, setOpened] = useState<FinanceRow | null>(null);
  const chosen = [narrowing.type, narrowing.location, narrowing.method, narrowing.processedBy].filter(Boolean).length;
  const [showFilters, setShowFilters] = useState(chosen > 0);
  const filtersId = useId();
  // Bumped by Clear, so a name still being typed goes with the rest.
  const [cleared, setCleared] = useState(0);

  const { read: locations, retry: retryLocations } = useRead<CatalogLocation[]>("finance-locations", fetchActiveLocations, {
    scope: "finance-lists",
  });
  const { read: processors, retry: retryProcessors } = useProcessors();

  // Only the newest read may land: a slow answer for the filters just left must
  // not be drawn under the ones now shown.
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++latest.current;
    setData(null);
    setError(null);
    onRows(null);
    try {
      const answer = await fetchFinance(api, timezone, filters);
      if (seq !== latest.current) return;
      setData(answer);
      onRows(answer.rows.length);
    } catch (err) {
      // A `401` or maintenance is answered by the sign-in and the maintenance screen.
      if (seq === latest.current && !answeredElsewhere(err)) setError(loadError(err));
    }
  }, [api, timezone, filters, onRows]);
  useEffect(() => {
    void load();
  }, [load]);

  // The page remembers which filters it was chosen under: any other filters read
  // from page one, so a shorter list never strands the reader past its end.
  const [paged, setPaged] = useState({ filters, page: 1 });
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const rows = data?.rows ?? [];
  const current = Math.min(paged.filters === filters ? paged.page : 1, Math.max(1, Math.ceil(rows.length / pageSize)));
  const visible = rows.slice((current - 1) * pageSize, current * pageSize);

  const search = useCallback(
    (q: string) => {
      onSearchWaiting(false);
      // The same words are the same list: leaving the box must not read it again.
      onNarrow((n) => (n.q === q ? n : { ...n, q }));
    },
    [onNarrow, onSearchWaiting],
  );

  const narrowed = chosen > 0 || narrowing.side !== "" || narrowing.q.trim() !== "";
  const thisYear = localDay(timezone).slice(0, 4);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <Search key={cleared} q={narrowing.q} onSearch={search} onWaiting={onSearchWaiting} />
        <Segments label="Which transactions" value={narrowing.side} onChange={(side) => onNarrow({ ...narrowing, side })} options={SIDES} />
        <Button
          type="button"
          variant="secondary"
          aria-expanded={showFilters}
          aria-controls={filtersId}
          onClick={() => setShowFilters((s) => !s)}
        >
          {chosen > 0 ? `Filters (${chosen})` : "Filters"}
        </Button>
      </div>

      <div id={filtersId} hidden={!showFilters} className="space-y-3">
        <div className="grid gap-3 sm:flex sm:flex-wrap">
          <Filter
            label="Type"
            value={narrowing.type}
            onChange={(type) => onNarrow({ ...narrowing, type })}
            options={FINANCE_TYPES.map((t) => ({ value: t, label: FINANCE_TYPE_LABEL[t] }))}
          />
          <Filter
            label="Location"
            value={narrowing.location}
            onChange={(location) => onNarrow({ ...narrowing, location })}
            options={[
              ...(locations.status === "loaded" ? namedOptions(locations.data) : []),
              // Not a null hole: most purchases record no Location at all, and
              // the bucket is how that stays visible instead of vanishing.
              { value: UNATTRIBUTED, label: "Unattributed" },
            ]}
          />
          {/* One payout channel at a time, for reconciling against the bank or
              the card statement. A Part Payment paid two ways matches either. */}
          <Filter
            label="Method"
            value={narrowing.method}
            onChange={(method) => onNarrow({ ...narrowing, method })}
            options={METHOD_CATEGORIES.map((m) => ({ value: m, label: METHOD_CATEGORY_LABEL[m] }))}
          />
          {/* A refund goes with the sale it returned, so In and Out answer for
              one person's sales; instructor pay is nobody's sale and drops out. */}
          <Filter
            label="Processed by"
            value={narrowing.processedBy}
            onChange={(processedBy) => onNarrow({ ...narrowing, processedBy })}
            options={processorFilterOptions(processors.status === "loaded" ? processors.data : [])}
          />
        </div>
        {processors.status === "failed" && (
          <LoadFailure
            what="your staff"
            variant="inline"
            detail="The Processed by filter is incomplete."
            onRetry={retryProcessors}
          />
        )}
        {locations.status === "failed" && (
          <LoadFailure what="the locations" variant="inline" detail="The Location filter is incomplete." onRetry={retryLocations} />
        )}
      </div>

      <div className="flex min-h-9 flex-wrap items-center gap-x-5 gap-y-1 px-0.5 text-sm text-muted">
        <p role="status" className="flex flex-wrap gap-x-5 gap-y-1">
          {data && (
            <>
              <span>{plural(rows.length, "transaction")}</span>
              {data.in_sgd !== undefined && <Total label="In" amount={data.in_sgd} />}
              {data.out_sgd !== undefined && <Total label="Out" amount={data.out_sgd} />}
            </>
          )}
        </p>
        {narrowed && (
          <span>
            {/* Its own segment would be a fifth for a question only the Summary asks. */}
            {narrowing.side === "discounted" && "Showing discounted sales. "}
            <button
              type="button"
              onClick={() => {
                setCleared((n) => n + 1);
                onSearchWaiting(false);
                onNarrow(NOTHING_NARROWED);
              }}
              className="min-h-9 rounded font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Clear filters
            </button>
          </span>
        )}
      </div>

      {/* A list that failed to load is never drawn as "Nothing in this period". */}
      {error ? (
        <div className={CARD}>
          <LoadFailure what="the transactions" detail={error.detail} onRetry={load} />
        </div>
      ) : !data ? (
        <div className="flex items-center justify-center py-16 text-muted">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : rows.length === 0 ? (
        narrowed ? (
          <EmptyState title="Nothing matches these filters" />
        ) : (
          <EmptyState title="Nothing in this period" />
        )
      ) : (
        <div className={cn(CARD, "@container")}>
          {byDay(timezone, visible).map((d, i) => (
            <section key={d.day} aria-labelledby={`${filtersId}-${d.day}`} className="border-t border-border first:border-t-0">
              <div className={cn("bg-paper px-4 py-2 text-sm text-muted @[680px]:grid @[680px]:px-5", ROW_COLUMNS)}>
                <h2 id={`${filtersId}-${d.day}`} className="text-sm font-semibold tracking-normal text-muted">
                  {formatPlainDay(d.day, d.day.startsWith(thisYear) ? "EEE d MMM" : "EEE d MMM yyyy")}
                </h2>
                {/* Over the page's first rows alone. A row says its own to a screen reader. */}
                {i === 0 && (
                  <>
                    <span aria-hidden className="hidden @[680px]:block">Type</span>
                    <span aria-hidden className="hidden @[680px]:block">Method or location</span>
                    <span aria-hidden className="hidden @[860px]:block">Processed by</span>
                  </>
                )}
              </div>
              <ul>
                {d.rows.map((r) => (
                  <li key={rowKey(r)} className="border-t border-border/60">
                    <TransactionRow row={r} onOpen={() => setOpened(r)} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <Pagination
            page={current}
            pageSize={pageSize}
            total={rows.length}
            onPageChange={(page) => setPaged({ filters, page })}
            onPageSizeChange={(n) => {
              setPageSize(n);
              setPaged({ filters, page: 1 });
            }}
            noun="transactions"
          />
        </div>
      )}

      {opened && (
        <TransactionPanel
          row={opened}
          onClose={() => setOpened(null)}
          onProcessedBy={(processed_by) => {
            setOpened({ ...opened, processed_by });
            // The list, its totals and who the filter offers follow.
            void load();
            retryProcessors();
          }}
          onEditPay={() => {
            setOpened(null);
            onEditPay(opened);
          }}
        />
      )}
    </div>
  );
}

function Total({ label, amount }: { label: string; amount: number }) {
  return (
    <span>
      {label} <span className="font-semibold tabular-nums text-ink">{signedSgd(amount)}</span>
    </span>
  );
}

function Filter({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: SelectMenuOption[];
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <SelectMenu
        id={id}
        value={value}
        onChange={onChange}
        className="sm:w-auto sm:min-w-44"
        fitOptions
        options={[{ value: "", label: "Any" }, ...options]}
      />
    </div>
  );
}

/* ----------------------------------- Rows ---------------------------------- */

/** A refund is red while the money is gone; one that came back is not. */
const isGone = (row: FinanceRow) => row.kind === "refund" && !cameBack(row);

/** 1-on-1 and 2-on-1 cost the studio different amounts, so the type says which. */
const typeOf = (row: FinanceRow) =>
  row.type === "pt_session" && row.session_type
    ? `PT Session, ${row.session_type === "2on1" ? "2-on-1" : "1-on-1"}`
    : FINANCE_TYPE_LABEL[row.type];

/**
 * The columns of a row and of the labels over them: who it is with, the type,
 * how it was paid, who processed it, the amount. Who processed it has one from
 * 860px; narrower, it is said under the name.
 */
const ROW_COLUMNS =
  "gap-x-3.5 @[680px]:grid-cols-[minmax(0,1.6fr)_9.5rem_minmax(0,11rem)_8rem_1rem] @[860px]:grid-cols-[minmax(0,1.5fr)_9rem_minmax(0,9rem)_minmax(0,11rem)_8rem_1rem]";

function TransactionRow({ row, onOpen }: { row: FinanceRow; onOpen: () => void }) {
  const amount = amountOf(row);
  const off = row.discount_sgd ?? 0;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={onOpen}
      className={cn(
        "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center px-4 py-2.5 text-left hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent @[680px]:px-5",
        ROW_COLUMNS,
      )}
    >
      <span className="min-w-0">
        <span className="block break-words text-sm font-semibold text-ink">{row.user_name ?? "No name"}</span>
        <span className="block break-words text-sm text-muted">{whatFor(row)}</span>
        {/* With no room for their columns, the type and how or where it was paid go under the name. */}
        <span className="block break-words text-xs text-muted @[680px]:hidden">
          {[typeOf(row), row.method_label ?? row.location_name].filter(Boolean).join(" · ")}
        </span>
        {row.processed_by && (
          <span className="block break-words text-xs text-muted @[860px]:hidden">Processed by: {row.processed_by.name}</span>
        )}
      </span>
      <span className="hidden @[680px]:block">
        <Badge tone={isGone(row) ? "error" : "neutral"}>{typeOf(row)}</Badge>
      </span>
      <span className="hidden min-w-0 break-words text-sm text-muted @[680px]:block">{row.method_label ?? row.location_name}</span>
      <span className={cn("hidden min-w-0 break-words text-sm @[860px]:block", row.processed_by?.by === "not_set" ? "text-muted" : "text-ink")}>
        {row.processed_by && <span className="sr-only">Processed by </span>}
        {row.processed_by?.name}
      </span>
      <span className="text-right">
        {amount === null ? (
          <Badge tone="warning">Needs pay</Badge>
        ) : (
          <span className={cn("block whitespace-nowrap text-base font-semibold tabular-nums", isGone(row) ? "text-error" : "text-ink")}>
            {signedSgd(amount)}
          </span>
        )}
        {row.kind !== "refund" && row.refunded ? (
          <span className="block text-sm text-error">Refunded</span>
        ) : row.complimentary ? (
          // Given, never sold: said so, or a real price against S$0 reads as a sale discounted to nothing.
          <span className="block text-sm text-muted">Free</span>
        ) : off > 0 ? (
          <span className="block whitespace-nowrap text-sm tabular-nums text-muted">{formatSgd(off)} off</span>
        ) : null}
      </span>
      <ChevronRight aria-hidden className="hidden h-4 w-4 text-muted @[680px]:block" />
    </button>
  );
}

/* ---------------------------------- Panel ---------------------------------- */

function TransactionPanel({
  row,
  onClose,
  onProcessedBy,
  onEditPay,
}: {
  row: FinanceRow;
  onClose: () => void;
  /** Another person processed it now, as saved. */
  onProcessedBy: (now: ProcessedBy) => void;
  onEditPay: () => void;
}) {
  const timezone = useStudioZone();
  const processed = row.processed_by;
  // A Refund says whose sale it returned; who added that sale is on the sale.
  const ownSale = processed && row.kind !== "refund" ? processed : null;
  const { read: details, retry: retryDetails } = useRead<SaleDetails>(
    `sale-details:${ownSale?.sale.id}`,
    (api) => fetchSaleDetails(api, ownSale!),
    { enabled: ownSale !== null, scope: "finance-sale-details" },
  );
  const known = details.status === "loaded" ? details.data : null;
  const amount = amountOf(row);
  const note = readOnlyNote(row);
  const sale = row.list_price_sgd !== null;
  const manual = row.pay_kind === "manual";
  const when = manual ? formatDate(timezone, row.occurred_at, "EEE d MMM yyyy") : formatDateTime(timezone, row.occurred_at);
  const facts: [string, React.ReactNode][] = [
    ["Date", when],
    ["Refund of", row.refund_of],
    ["List price", sale && formatSgd(row.list_price_sgd!)],
    ["Discount", row.discount_sgd ? signedSgd(-row.discount_sgd) : null],
    ["Promo code", row.promo_code],
    ["Paid", sale && row.paid_sgd !== null && formatSgd(row.paid_sgd)],
    ["Method", row.method_label],
    [
      "Processed by",
      processed && (
        <ProcessedByValue
          value={processed}
          what={row.variant ?? typeOf(row)}
          customerName={row.user_name ?? "Customer"}
          onChanged={ownSale ? onProcessedBy : undefined}
          className="justify-end"
        />
      ),
    ],
    ["Added by", known?.added_by],
    ["PayNow confirmed by", known?.paynow_confirmed_by],
    ["Location", row.unattributed ? "Unattributed" : row.location_name],
    ["Entity", row.entity_name ?? NO_ENTITY_LABEL],
  ];
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row.user_name ?? "No name"}
      // "Refund failed" and "Dispute won" say it alone.
      description={[!cameBack(row) && typeOf(row), row.variant].filter(Boolean).join(", ")}
      dirty={false}
      // Down the right side on a wide screen, so the list it came from stays in view.
      className="sm:ml-auto sm:h-full sm:max-w-md"
    >
      <p className={cn("text-title font-semibold tabular-nums", isGone(row) ? "text-error" : "text-ink")}>
        {amount === null ? "No amount yet" : signedSgd(amount)}
      </p>
      {cameBack(row) && <p className="mt-1 text-sm text-muted">Back with you from this day, so it comes off your refunds</p>}
      {row.kind !== "refund" && row.refunded && <p className="mt-1 text-sm text-error">Refunded since</p>}
      {row.complimentary && <p className="mt-1 text-sm text-muted">Given free, and counted in no total</p>}
      <dl className="mt-5">
        {facts.map(
          ([label, value]) =>
            value && (
              <div key={label} className="flex justify-between gap-4 border-t border-border py-2.5 text-sm">
                <dt className="shrink-0 text-muted">{label}</dt>
                <dd className="min-w-0 break-words text-right font-medium tabular-nums text-ink">{value}</dd>
              </div>
            ),
        )}
      </dl>
      {ownSale && details.status === "failed" && (
        <LoadFailure what="who added this sale" variant="inline" onRetry={retryDetails} className="mt-2" />
      )}
      {row.pay_kind !== null && (
        <div className="mt-2 border-t border-border pt-4">
          <h3 className="mb-2 text-sm font-semibold text-ink">Changes to this amount</h3>
          <PayHistory row={row} />
        </div>
      )}
      {row.editable && (
        <Button type="button" className="mt-5 w-full" onClick={onEditPay}>
          {amount === null ? "Set pay" : "Change amount"}
        </Button>
      )}
      {note && <p className="mt-5 text-sm text-muted">{note}</p>}
    </Dialog>
  );
}
