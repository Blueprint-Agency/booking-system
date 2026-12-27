"use client";
import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AlertCircle, Download, Loader2, Plus, Trash2 } from "lucide-react";
import {
  EmptyState,
  PageHeader,
  Button,
  Dialog,
  DialogFooter,
  Input,
  Label,
  LoadFailure,
  Pagination,
  Select,
  DEFAULT_PAGE_SIZE,
} from "@/components/ui";
import { DateRangeFilter } from "@/components/date-range-filter";
import { useStudioZone } from "@/components/brand/brand-provider";
import { presetRange, type DateRange } from "@/lib/date-range";
import { useWorkspace } from "@/lib/workspace-context";
import { getPortalToken } from "@/lib/portal-auth";
import type { Api } from "@/lib/api";
import { answeredElsewhere, loadError, type LoadError } from "@/lib/failed-read";
import {
  fetchActiveInstructors,
  fetchActiveLocations,
  type CatalogInstructor,
  type CatalogLocation,
} from "@/lib/catalog";
import { EARLIEST_DATE, LATEST_DATE, formatDate, formatSgd, formatTime } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { toast } from "sonner";
import {
  FINANCE_TYPE_LABEL,
  FINANCE_TYPES,
  METHOD_CATEGORIES,
  METHOD_CATEGORY_LABEL,
  NO_ENTITY_LABEL,
  UNATTRIBUTED,
  createManualEntry,
  deleteManualEntry,
  downloadFinanceCsv,
  entityFilterOptions,
  entityScopeName,
  fetchFinance,
  fetchFinanceOverview,
  financeErrorMessage,
  financeNeedsReload,
  financeSearch,
  parseFinanceSearch,
  saveInstructorPay,
  type FinanceFilters,
  type FinanceOverview,
  type FinanceResponse,
  type FinanceRow,
} from "@/lib/finance";
import { ALL_ENTITIES, showEntityFilter } from "@/lib/entities";
import { useEntities } from "@/lib/use-entities";
import { OverviewPanel } from "./overview";

/**
 * Finance — every transaction in a period, money in and money out.
 *
 * The page reads top-down as one period: the period control sits with the
 * overview at the top and drives BOTH halves, and the filters below it narrow
 * only the ledger. That split is the point — a headline figure that moved
 * because of a filter the reader has already scrolled past is a lie, so the
 * narrowing controls are downstream of the figures they cannot change.
 *
 * The ledger is a general transaction list, not a payroll sheet: one row per
 * transaction, with the person on one side (member OR instructor) and what they
 * transacted on the other (type, then which one of it). Instructor Pay is one
 * type among many rather than the shape of the whole table.
 *
 * Two things this screen must never do, both of which it would be easy to do by
 * accident:
 *
 *   1. Total anything. Every figure comes from the backend and covers the whole
 *      period; the table is paginated, and page totals would quietly answer a
 *      different question than the one the admin asked.
 *   2. Decide which rows are editable. `row.editable` says so. A purchase or a
 *      Refund is the payment provider's record, and an edit box on one would be
 *      an invitation to make our books disagree with theirs.
 */

// `useSearchParams` needs a Suspense boundary above it, or the build bails out
// of prerendering the whole route.
export default function FinancePage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-16 text-muted">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      }
    >
      <FinanceScreen />
    </Suspense>
  );
}

/** Wait this long after the last keystroke before reading the period's ledger again. */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * The User box. It holds what is being typed and hands it on once the typing
 * stops or the box is left, so a name is one read of the period's whole ledger,
 * not one a letter. Until then `onWaiting` says the ledger is not yet what the
 * box says, and the page keeps Export shut.
 */
function UserSearch({
  id,
  q,
  onSearch,
  onWaiting,
}: {
  id: string;
  q: string;
  onSearch: (q: string) => void;
  onWaiting: (waiting: boolean) => void;
}) {
  const [typed, setTyped] = useState(q);
  useEffect(() => {
    if (typed === q) return;
    const t = setTimeout(() => onSearch(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [typed, q, onSearch]);
  return (
    <input
      id={id}
      type="search"
      value={typed}
      onChange={(e) => {
        setTyped(e.target.value);
        onWaiting(e.target.value !== q);
      }}
      onBlur={() => onSearch(typed)}
      placeholder="Customer or instructor…"
      className="h-10 w-full rounded-lg border sm:h-9 sm:w-auto sm:min-w-[14rem] border-border bg-card px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    />
  );
}

function FinanceScreen() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  // Read once: afterwards the screen owns its filter and writes it back.
  const searchParams = useSearchParams();
  const [initial] = useState(() => parseFinanceSearch(searchParams.toString(), presetRange(timezone, "month")));

  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);
  const [locations, setLocations] = useState<CatalogLocation[]>([]);

  // The period is shared by both halves of the page; everything else narrows
  // the ledger alone.
  const [range, setRange] = useState<DateRange>(initial.range);
  const [type, setType] = useState("");
  const [q, setQ] = useState("");
  // Whether the User box says something the ledger has not been asked for yet.
  const [searchWaiting, setSearchWaiting] = useState(false);
  const searchUser = useCallback((typed: string) => {
    setQ(typed);
    setSearchWaiting(false);
  }, []);
  const [location, setLocation] = useState("");
  const [needsPay, setNeedsPay] = useState(initial.needsPay);
  const [method, setMethod] = useState("");
  // The one narrowing control that also narrows the figures: an Entity is what
  // the whole page can be about, so it rides with the period.
  const [entity, setEntity] = useState(ALL_ENTITIES);
  const { entities, status: entitiesStatus, reload: reloadEntities } = useEntities();

  // Needs pay and the period live in the address bar, so a bell link opens on
  // them and a reload keeps them. After commit, not in an updater: Next patches
  // `replaceState` to update its Router.
  useEffect(() => {
    window.history.replaceState(null, "", financeSearch({ needsPay, range }));
  }, [needsPay, range]);

  const [overview, setOverview] = useState<FinanceOverview | null>(null);
  // The overview or the filters' lists could not be read: said, never a spinner
  // that never ends or a Location filter with only "Unattributed" in it.
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [listsFailed, setListsFailed] = useState(false);
  const [listsAttempt, setListsAttempt] = useState(0);
  const [data, setData] = useState<FinanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [exporting, setExporting] = useState(false);

  // Local draft values for the inline-editable amount cells.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const filters: FinanceFilters = useMemo(
    () => ({ type, q, location, entity, needsPay, method, range }),
    [type, q, location, entity, needsPay, method, range],
  );

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    void (async () => {
      try {
        const [ins, loc] = await Promise.all([
          fetchActiveInstructors(api),
          fetchActiveLocations(api),
        ]);
        if (cancelled) return;
        setInstructors(ins);
        setLocations(loc);
        setListsFailed(false);
      } catch (err) {
        // The table still loads; the filters say they are incomplete.
        if (!cancelled && !answeredElsewhere(err)) setListsFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, listsAttempt]);

  // The overview reloads on the period and the Entity alone. Kept separate from
  // the ledger's effect so typing in the search box doesn't re-run four
  // analytics queries.
  // Only the newest read may land, here and in the ledger's below: a slow answer
  // for the filters just left must not be drawn under the ones now shown.
  const latestOverview = useRef(0);
  const loadOverview = useCallback(async () => {
    if (!api) return;
    const seq = ++latestOverview.current;
    setOverview(null);
    setOverviewFailed(false);
    try {
      const answer = await fetchFinanceOverview(api, timezone, range, entity);
      if (seq === latestOverview.current) setOverview(answer);
    } catch (err) {
      if (seq === latestOverview.current && !answeredElsewhere(err)) setOverviewFailed(true);
    }
  }, [api, timezone, range, entity]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++latestLoad.current;
    setLoading(true);
    setError(null);
    // Drop the old period's rows before asking for the new one's.
    setData(null);
    try {
      const answer = await fetchFinance(api, timezone, filters);
      if (seq !== latestLoad.current) return;
      setData(answer);
      setDrafts({});
    } catch (err) {
      if (seq !== latestLoad.current) return;
      // A `401` or maintenance is answered by the sign-in and the maintenance screen.
      if (!answeredElsewhere(err)) setError(loadError(err));
    } finally {
      if (seq === latestLoad.current) setLoading(false);
    }
  }, [api, timezone, filters]);

  useEffect(() => {
    void load();
  }, [load]);

  // The reads for the filters now shown. A save or a delete reloads once it is
  // answered, by when the filters may have moved on from the ones it began under.
  const reads = useRef({ load, loadOverview });
  useEffect(() => {
    reads.current = { load, loadOverview };
  }, [load, loadOverview]);

  /** Both halves read the same period, so a write has to refresh both. */
  const reload = useCallback(async () => {
    await Promise.all([reads.current.load(), reads.current.loadOverview()]);
  }, []);

  // Paged here rather than with `usePaged`: a write reloads the ledger (which
  // empties it first), and saving a pay cell on page three must not bounce the
  // reader back to page one. Only a filter change does that.
  // The page remembers which filters it was chosen under: a filter change that
  // shrinks the result set must not leave the reader stranded on a page that
  // no longer exists, so any other filters read as page one.
  const [paged, setPaged] = useState({ filters, page: 1 });
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const page = paged.filters === filters ? paged.page : 1;
  const setPage = (p: number) => setPaged({ filters, page: p });

  const rows = data?.rows ?? [];
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(page, pageCount);
  const visible = rows.slice((current - 1) * pageSize, current * pageSize);

  const rowKey = (r: FinanceRow) => `${r.kind}:${r.id}:${r.instructor_id ?? ""}`;

  async function saveAmount(row: FinanceRow) {
    if (!api) return;
    const key = rowKey(row);
    const raw = drafts[key];
    if (raw === undefined) return; // untouched
    const trimmed = raw.trim();
    const next = trimmed === "" ? null : Number(trimmed);
    // Only a manual entry goes below zero: it is a deduction.
    if (next !== null && (Number.isNaN(next) || (next < 0 && row.kind !== "manual"))) {
      toast.error("Enter a valid amount.");
      return;
    }
    if (next === (row.pay_sgd ?? null)) {
      setDrafts((d) => {
        const { [key]: _, ...rest } = d;
        return rest;
      });
      return;
    }
    setSavingKey(key);
    try {
      await saveInstructorPay(api, row, next);
      toast.success("Pay updated");
      await reload();
    } catch (err) {
      toast.error(financeErrorMessage(err));
      // The session or the assignment is gone: reload so the stale row (and the
      // draft still sitting in its box, looking saved) is replaced by the truth.
      if (financeNeedsReload(err)) await reload();
    } finally {
      setSavingKey(null);
    }
  }

  async function handleDeleteManual(row: FinanceRow) {
    if (!api) return;
    if (!window.confirm("Delete this entry? This cannot be undone.")) return;
    setDeletingId(row.id);
    try {
      await deleteManualEntry(api, row.id);
      toast.success("Entry deleted");
      await reload();
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't delete"));
      if (financeNeedsReload(err)) await reload();
    } finally {
      setDeletingId(null);
    }
  }

  /**
   * The Money out cell: the inline pay box on an editable row, a dash on the
   * rest. One render for the phone cards and the table both, so the two can't
   * drift in what they let a reader edit. The box and the delete button grow
   * to thumb size below md, where they are tapped rather than clicked.
   */
  function renderMoneyOut(row: FinanceRow) {
    if (!row.editable) return <span className="text-muted">—</span>;
    const key = rowKey(row);
    const draft = drafts[key] ?? (row.pay_sgd == null ? "" : String(row.pay_sgd));
    return (
      <div className="flex items-center justify-end gap-2">
        {savingKey === key && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" />}
        <div className="relative">
          <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-muted">
            S$
          </span>
          <input
            type="number"
            min={row.kind === "manual" ? undefined : 0}
            step="0.01"
            // A phone's decimal keypad has no minus key, which a deduction needs.
            inputMode={row.kind === "manual" ? undefined : "decimal"}
            placeholder="—"
            aria-label={`Pay for ${row.variant ?? FINANCE_TYPE_LABEL[row.type]}${
              row.user_name ? ` — ${row.user_name}` : ""
            }`}
            value={draft}
            onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
            onBlur={() => void saveAmount(row)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            className={`h-10 w-28 rounded-lg border py-1 pl-7 pr-2 text-right text-sm tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-9 ${
              row.unpriced ? "border-warning/50 bg-warning/10" : "border-border bg-paper"
            }`}
          />
        </div>
        {row.kind === "manual" && (
          <button
            type="button"
            aria-label="Delete entry"
            disabled={deletingId === row.id}
            onClick={() => void handleDeleteManual(row)}
            className="rounded-md p-3 text-muted hover:bg-error/10 hover:text-error disabled:opacity-50 md:p-1.5"
          >
            {deletingId === row.id ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>
    );
  }

  async function handleExport() {
    if (!api) return;
    setExporting(true);
    try {
      await downloadFinanceCsv(getPortalToken, timezone, filters);
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't export"));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Finance"
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={exporting || searchWaiting || rows.length === 0}
              onClick={() => void handleExport()}
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}{" "}
              Export CSV
            </Button>
            <Button type="button" onClick={() => setShowCreate(true)}>
              <Plus className="h-4 w-4" /> Add entry
            </Button>
          </div>
        }
      />

      {/* The period. Drives the overview AND the ledger, so it sits above both
          rather than inside either. */}
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
        <DateRangeFilter value={range} onChange={setRange} />
        {/* Only a studio with two or more Entities has one to choose: with
            one it would narrow nothing. Beside the period because it narrows
            the figures below as well as the table. */}
        {showEntityFilter(entities) && (
          <FilterSelect
            label="Entity"
            value={entity}
            onChange={setEntity}
            allLabel="All entities"
            options={entityFilterOptions(entities)}
          />
        )}
      </div>

      {entitiesStatus === "failed" && (
        <LoadFailure
          what="the entity list"
          variant="inline"
          detail="The Entity filter is unavailable."
          onRetry={reloadEntities}
          className="mb-4"
        />
      )}

      {overview ? (
        <OverviewPanel
          data={overview}
          unpricedCount={overview.unpriced_count}
          entityName={entityScopeName(entity, entities)}
        />
      ) : overviewFailed ? (
        <div className="rounded-xl border border-border bg-card shadow-soft">
          <LoadFailure what="the period's figures" onRetry={loadOverview} className="py-6" />
        </div>
      ) : (
        // Holds roughly the figures' height, so the ledger doesn't jump up and
        // back down on every change of period.
        <div className="flex min-h-[36rem] items-center justify-center text-muted">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      )}

      <h2 className="mt-10 text-base font-semibold text-ink">Transactions</h2>

      {/* Filters — these narrow the table only, never the figures above. */}
      {/* On a phone each filter takes the full row — side by side they either
          overflowed the page or wrapped into ragged half-width leftovers. */}
      <div className="my-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <div className="space-y-1.5">
          <label htmlFor="fin-user" className="block text-xs font-medium text-muted">
            User
          </label>
          {/* One box for members and instructors both: which side of the studio
              a name is on is what the Type column says, and needing to know it
              before you can search is the instructor-shaped assumption this
              screen is getting rid of. */}
          <UserSearch id="fin-user" q={q} onSearch={searchUser} onWaiting={setSearchWaiting} />
        </div>
        <FilterSelect
          label="Type"
          value={type}
          onChange={setType}
          allLabel="All types"
          options={FINANCE_TYPES.map((t) => ({ val: t, label: FINANCE_TYPE_LABEL[t] }))}
        />
        <FilterSelect
          label="Location"
          value={location}
          onChange={setLocation}
          allLabel="All locations"
          options={[
            ...locations.map((l) => ({ val: l.id, label: l.name })),
            // Not a null hole: most purchases record no Location at all, and
            // the bucket is how that stays visible instead of vanishing.
            { val: UNATTRIBUTED, label: "Unattributed" },
          ]}
        />
        {/* One payout channel at a time, for reconciling against the bank or
            the card statement. A Part Payment paid two ways matches either. */}
        <FilterSelect
          label="Method"
          value={method}
          onChange={setMethod}
          allLabel="All methods"
          options={METHOD_CATEGORIES.map((m) => ({ val: m, label: METHOD_CATEGORY_LABEL[m] }))}
        />
        <label className="flex h-10 items-center gap-2 text-xs font-medium text-muted sm:h-9">
          <input
            type="checkbox"
            checked={needsPay}
            onChange={(e) => setNeedsPay(e.target.checked)}
            className="h-4 w-4 rounded border-border accent-accent"
          />
          Needs pay only
        </label>
      </div>

      {data && data.unpriced_count > 0 && !needsPay && (
        <button
          type="button"
          onClick={() => setNeedsPay(true)}
          className="mb-4 flex w-full items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-left text-xs text-warning-ink hover:bg-warning/20"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          {data.unpriced_count} completed{" "}
          {data.unpriced_count === 1 ? "session has" : "sessions have"} no pay set —
          Net excludes them. Show only those.
        </button>
      )}

      {listsFailed && (
        <LoadFailure
          what="the Location and instructor lists"
          variant="inline"
          detail="Those filters are incomplete."
          onRetry={() => setListsAttempt((n) => n + 1)}
          className="mb-4"
        />
      )}

      {/* A ledger that failed to load is never drawn as "Nothing in this period". */}
      {error ? (
        <div className="rounded-xl border border-border bg-card shadow-soft">
          <LoadFailure what="the transactions" detail={error.detail} onRetry={load} />
        </div>
      ) : loading ? (
        <div className="flex items-center justify-center py-16 text-muted">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : rows.length === 0 ? (
        // A filter below the figures can empty the table while the period above
        // still has money in it: "nothing in this period" would contradict the
        // tiles on the same screen.
        type || q.trim() || location || method || needsPay ? (
          <EmptyState
            title="Nothing matches these filters"
            description="No transaction in this period matches. Clear a filter to widen it."
          />
        ) : (
          <EmptyState
            title="Nothing in this period"
            description="Purchases, refunds and completed sessions appear here."
          />
        )
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          {/* Phones get one card per transaction: twelve columns scrolled
              sideways put the pay box — the one thing to edit here — a long
              swipe away from the name it belongs to. Same fields, stacked. */}
          <ul className="divide-y divide-border md:hidden">
            {visible.map((row) => (
              <li key={rowKey(row)} className="space-y-2 px-4 py-3">
                <div className="min-w-0">
                  <div className="break-words text-sm font-medium text-ink">
                    {row.user_name ?? <span className="text-muted">—</span>}
                  </div>
                  <div className="text-xs text-muted">
                    {formatDate(timezone, row.occurred_at)} · {formatTime(timezone, row.occurred_at)}
                  </div>
                  <div className="mt-1.5 leading-6">
                    <RowTags row={row} />
                  </div>
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                  <MobileField label="Variant" wide>
                    <span className="break-words text-ink">
                      {row.variant ?? <span className="text-muted">—</span>}
                    </span>
                  </MobileField>
                  <MobileField label="Price">
                    <span className="text-muted">
                      {row.list_price_sgd == null ? "—" : formatSgd(row.list_price_sgd)}
                    </span>
                  </MobileField>
                  <MobileField label="Discount">
                    <Discount row={row} />
                  </MobileField>
                  <MobileField label="Location">
                    <span className="break-words text-muted">
                      <LocationName row={row} />
                    </span>
                  </MobileField>
                  <MobileField label="Entity">
                    <span className="break-words text-muted">
                      <EntityName row={row} />
                    </span>
                  </MobileField>
                  <MobileField label="Code">
                    <PromoCode row={row} />
                  </MobileField>
                  <MobileField label="Money in">
                    <MoneyIn row={row} />
                  </MobileField>
                  <MobileField label="Method">
                    <span className="text-muted">{row.method_label ?? "—"}</span>
                  </MobileField>
                </dl>
                <div className="flex items-center justify-between gap-3 border-t border-border pt-2">
                  <span className="text-xs text-muted">Money out</span>
                  {renderMoneyOut(row)}
                </div>
              </li>
            ))}
          </ul>
          <div className="@container hidden overflow-x-auto md:block">
            {/* Facts read together share a cell, the lesser one beneath: a
                column each made thirteen, which on a laptop pushed the pay box
                off the right edge. min-w makes the wrapper's overflow-x-auto
                actually do something where even these don't fit, and Money out
                stays in view while the rest scrolls under it. */}
            <table className="w-full min-w-[960px] text-sm">
              <thead>
                <tr className="whitespace-nowrap border-b border-border text-left text-xs text-muted">
                  <th className="py-2.5 pl-5 pr-3 font-medium">Date</th>
                  <th className="px-2 py-2.5 font-medium">User</th>
                  <th className="px-2 py-2.5 font-medium">Type</th>
                  <th className="px-2 py-2.5 font-medium">Variant</th>
                  <th className="px-2 py-2.5 font-medium">Location / Entity</th>
                  <th className="px-2 py-2.5 text-right font-medium">Price</th>
                  <th className="px-2 py-2.5 text-right font-medium">Discount / Code</th>
                  <th className="px-2 py-2.5 text-right font-medium">Money in / Method</th>
                  <th className={`font-medium ${PINNED_CELL}`}>Money out</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visible.map((row) => (
                  <tr key={rowKey(row)} className="group hover:bg-paper">
                    <td className="whitespace-nowrap py-2.5 pl-5 pr-3 text-ink">
                      {formatDate(timezone, row.occurred_at)}
                      <Beneath>{formatTime(timezone, row.occurred_at)}</Beneath>
                    </td>
                    <td className="px-2 py-2.5 font-medium text-ink">
                      {row.user_name ?? <span className="text-muted">—</span>}
                    </td>
                    <td className="px-2 py-2.5 leading-6">
                      <RowTags row={row} />
                    </td>
                    <td className="px-2 py-2.5 text-ink">
                      {row.variant ?? <span className="text-muted">—</span>}
                    </td>
                    <td className="px-2 py-2.5 text-ink">
                      <LocationName row={row} />
                      <Beneath>
                        <EntityName row={row} />
                      </Beneath>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2.5 text-right tabular-nums text-muted">
                      {row.list_price_sgd == null ? "—" : formatSgd(row.list_price_sgd)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-2.5 text-right tabular-nums">
                      <Discount row={row} />
                      {row.promo_code && <Beneath>{row.promo_code}</Beneath>}
                    </td>
                    <td className="px-2 py-2.5 text-right font-medium tabular-nums">
                      <span className="whitespace-nowrap">
                        <MoneyIn row={row} />
                      </span>
                      {row.method_label && <Beneath>{row.method_label}</Beneath>}
                    </td>
                    <td className={`group-hover:bg-paper ${PINNED_CELL}`}>{renderMoneyOut(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            page={current}
            pageSize={pageSize}
            total={rows.length}
            onPageChange={setPage}
            onPageSizeChange={(n) => {
              setPageSize(n);
              setPage(1);
            }}
            noun="transactions"
          />
        </div>
      )}

      {showCreate && (
        <ManualEntryDialog
          api={api}
          instructors={instructors}
          onClose={() => setShowCreate(false)}
          onCreated={async () => {
            setShowCreate(false);
            await reload();
          }}
        />
      )}
    </div>
  );
}

/**
 * The Type cell. A PT Session says which shape it was, because 1-on-1 and 2-on-1
 * cost the studio different amounts and reading them as one line hides that.
 */
function TypeTag({ row }: { row: FinanceRow }) {
  const label =
    row.type === "pt_session" && row.session_type
      ? `PT Session · ${row.session_type === "2on1" ? "2-on-1" : "1-on-1"}`
      : FINANCE_TYPE_LABEL[row.type];
  const danger = row.type === "refund";
  return (
    <span
      className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
        danger ? "bg-error/10 text-error" : "bg-warm text-ink"
      }`}
    >
      {label}
    </span>
  );
}

/** The Type cell's tags: the type itself, then any Refunded / Free marker. */
function RowTags({ row }: { row: FinanceRow }) {
  return (
    <>
      <TypeTag row={row} />
      {row.refunded && row.kind !== "refund" && (
        <span className="ml-1.5 rounded-full bg-error/10 px-2 py-0.5 text-[11px] font-medium text-error">
          Refunded
        </span>
      )}
      {/* Given by an admin, never sold. Said on the row because the
          numbers beside it — a real list price against S$0 — otherwise read as
          a sale discounted to nothing, which is what the backend's marker
          exists to tell apart. It counts towards no total, here or in the
          tiles. */}
      {row.complimentary && (
        <span className="ml-1.5 rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted">
          Free
        </span>
      )}
    </>
  );
}

function LocationName({ row }: { row: FinanceRow }) {
  return row.unattributed ? (
    <span className="text-muted">Unattributed</span>
  ) : (
    <>{row.location_name}</>
  );
}

/** The Entity the row is filed under, or a faint "No entity" (as Unattributed is). */
function EntityName({ row }: { row: FinanceRow }) {
  return row.entity_name ? <>{row.entity_name}</> : <span className="text-muted">{NO_ENTITY_LABEL}</span>;
}

function Discount({ row }: { row: FinanceRow }) {
  return row.discount_sgd == null || row.discount_sgd === 0 ? (
    <span className="text-muted">—</span>
  ) : (
    <span className="text-accent">−{formatSgd(row.discount_sgd)}</span>
  );
}

function PromoCode({ row }: { row: FinanceRow }) {
  return row.promo_code ? (
    <span className="rounded border border-border bg-paper px-1.5 py-0.5 text-[11px] text-ink">
      {row.promo_code}
    </span>
  ) : (
    <span className="text-muted">—</span>
  );
}

function MoneyIn({ row }: { row: FinanceRow }) {
  return row.paid_sgd == null ? (
    <span className="text-muted">—</span>
  ) : (
    <span className={row.paid_sgd < 0 ? "text-error" : "text-ink"}>
      {formatSgd(row.paid_sgd)}
    </span>
  );
}

/**
 * The Money out column, pinned to the table's right side. Below 960px the table
 * scrolls, and the column gets an edge: drawn by a pseudo-element, because in a
 * collapsed table a border doesn't travel with a sticky cell and a shadow isn't
 * painted at all.
 */
const PINNED_CELL =
  "sticky right-0 bg-card py-2.5 pl-3 pr-5 text-right before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-border @[960px]:before:hidden";

/** The lesser half of a table cell, on its own line under the fact it goes with. */
function Beneath({ children }: { children: React.ReactNode }) {
  return <span className="block text-xs font-normal text-muted">{children}</span>;
}

/** One labelled figure on a phone ledger card. */
function MobileField({
  label,
  wide,
  children,
}: {
  label: string;
  /** Spans both columns — for free text that would wrap a half-width cell. */
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`min-w-0 ${wide ? "col-span-2" : ""}`}>
      <dt className="text-muted">{label}</dt>
      <dd className="mt-0.5 break-words tabular-nums">{children}</dd>
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  allLabel,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  allLabel: string;
  options: { val: string; label: string }[];
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium text-muted">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-10 w-full rounded-lg border sm:h-9 sm:w-auto sm:min-w-[10rem] border-border bg-card px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <option value="">{allLabel}</option>
        {options.map((o) => (
          <option key={o.val} value={o.val}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function ManualEntryDialog({
  api,
  instructors,
  onClose,
  onCreated,
}: {
  api: Api | null;
  instructors: CatalogInstructor[];
  onClose: () => void;
  onCreated: () => void | Promise<void>;
}) {
  const [instructorId, setInstructorId] = useState("");
  const [direction, setDirection] = useState<"pay" | "deduct">("pay");
  const [amount, setAmount] = useState("");
  const [label, setLabel] = useState("");
  const timezone = useStudioZone();
  const [date, setDate] = useState(() => localDay(timezone));
  const [saving, setSaving] = useState(false);

  const amountNum = Number(amount);
  const valid =
    instructorId !== "" &&
    amount.trim() !== "" &&
    !Number.isNaN(amountNum) &&
    amountNum >= 0 &&
    label.trim() !== "" &&
    date !== "";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!api || !valid) return;
    setSaving(true);
    try {
      await createManualEntry(api, {
        instructorId,
        amountSgd: direction === "deduct" ? -amountNum : amountNum,
        label: label.trim(),
        day: date,
        timezone,
      });
      toast.success("Entry created");
      await onCreated();
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't create"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Add pay entry" busy={saving}>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label htmlFor="me-instructor">Instructor</Label>
          <Select
            id="me-instructor"
            required
            value={instructorId}
            onChange={(e) => setInstructorId(e.target.value)}
          >
            <option value="">Select instructor…</option>
            {instructors.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-direction">Type</Label>
          <Select
            id="me-direction"
            value={direction}
            onChange={(e) => setDirection(e.target.value === "deduct" ? "deduct" : "pay")}
          >
            <option value="pay">Extra pay</option>
            <option value="deduct">Deduction</option>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-amount">Amount (S$)</Label>
          <Input
            id="me-amount"
            type="number"
            min={0}
            step="0.01"
            inputMode="decimal"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-label">Label</Label>
          <Input
            id="me-label"
            required
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={direction === "deduct" ? "e.g. Overpaid in January" : "e.g. Cover for Jane, Jan workshop bonus"}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-date">Date</Label>
          <Input
            id="me-date"
            type="date"
            required
            min={EARLIEST_DATE}
            max={LATEST_DATE}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={!valid || saving}>
            {saving ? "Creating…" : "Create"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
