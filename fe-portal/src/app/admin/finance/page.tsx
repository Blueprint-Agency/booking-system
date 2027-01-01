"use client";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Badge, Button, LoadFailure, PageHeader, SelectMenu } from "@/components/ui";
import { presetRange, type DateRange } from "@/lib/date-range";
import { ALL_ENTITIES, showEntityFilter } from "@/lib/entities";
import { answeredElsewhere } from "@/lib/failed-read";
import {
  FINANCE_TABS,
  downloadFinanceCsv,
  entityFilterOptions,
  entityScopeName,
  fetchFinanceAttention,
  fetchFinanceOverview,
  financeErrorMessage,
  financeSearch,
  parseFinanceSearch,
  parseFinanceTab,
  type FinanceFilters,
  type FinanceOverview,
  type FinanceRow,
  type FinanceTab,
  type LedgerSide,
} from "@/lib/finance";
import { manualEntryAdded, plural, rowKey } from "@/lib/finance-view";
import { localDay } from "@/lib/local-day";
import { getPortalToken } from "@/lib/portal-auth";
import { useEntities } from "@/lib/use-entities";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { InstructorPay, type PayTarget } from "./instructor-pay";
import { ManualEntryDialog } from "./manual-entry-dialog";
import { PeriodSelect } from "./period-select";
import { CARD, Summary } from "./summary";
import { NOTHING_NARROWED, Transactions, type LedgerNarrowing } from "./transactions";

/**
 * Finance: what the period earned, what instructors are owed in it, and every
 * transaction in it, on three tabs that read one period and one Entity
 * (be/docs/adr/0017-finance-has-three-tabs.md).
 *
 * The header holds what the whole page is about. What narrows the transactions
 * sits on their own tab, where the figures it moves are beside it and no
 * headline is in sight for it to seem to change.
 */

// `useSearchParams` needs a Suspense boundary above it, or the build bails out
// of prerendering the whole route.
export default function FinancePage() {
  return (
    <Suspense fallback={<Waiting />}>
      <FinanceScreen />
    </Suspense>
  );
}

const TAB_LABEL: Record<FinanceTab, string> = {
  summary: "Summary",
  pay: "Instructor pay",
  transactions: "Transactions",
};

function FinanceScreen() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  // Read once: afterwards the screen owns its state and writes it back.
  const searchParams = useSearchParams();
  const [initial] = useState(() => {
    const search = searchParams.toString();
    return { ...parseFinanceSearch(search, presetRange(timezone, "month")), tab: parseFinanceTab(search) };
  });

  const [tab, setTab] = useState<FinanceTab>(initial.tab);
  const [range, setRange] = useState<DateRange>(initial.range);
  const [entity, setEntity] = useState(ALL_ENTITIES);
  const { entities, status: entitiesStatus, reload: reloadEntities } = useEntities();
  const [onlyUnset, setOnlyUnset] = useState(initial.needsPay);
  const [narrowing, setNarrowing] = useState<LedgerNarrowing>(NOTHING_NARROWED);
  // Whether the search box says something the list has not been asked for yet.
  const [searchWaiting, setSearchWaiting] = useState(false);
  const [rowCount, setRowCount] = useState<number | null>(null);

  // The tab, Needs an amount and the period live in the address bar, so a bell
  // link opens on them and a reload keeps them. After commit, not in an updater:
  // Next patches `replaceState` to update its Router.
  useEffect(() => {
    window.history.replaceState(null, "", financeSearch({ needsPay: tab === "pay" && onlyUnset, range, tab }));
  }, [tab, onlyUnset, range]);

  // Only the newest read may land: a slow answer for the period just left must
  // not be drawn under the one now shown.
  const [overview, setOverview] = useState<FinanceOverview | null>(null);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const latest = useRef(0);
  const loadOverview = useCallback(
    async (quiet = false) => {
      if (!api) return;
      const seq = ++latest.current;
      if (!quiet) setOverview(null);
      setOverviewFailed(false);
      try {
        const answer = await fetchFinanceOverview(api, timezone, range, entity);
        if (seq === latest.current) setOverview(answer);
      } catch (err) {
        if (seq !== latest.current || answeredElsewhere(err)) return;
        // Figures from before a change just made are not left standing as if after it.
        setOverview(null);
        setOverviewFailed(true);
      }
    },
    [api, timezone, range, entity],
  );
  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);
  // A save may answer after the period moved on: it refreshes the one now shown.
  const refresh = useRef(loadOverview);
  useEffect(() => {
    refresh.current = loadOverview;
  }, [loadOverview]);
  const refreshFigures = useCallback(() => void refresh.current(true), []);

  const { read: attention, retry: retryAttention } = useRead("finance-attention", fetchFinanceAttention, {
    scope: "finance-attention",
  });

  // Instructor pay stays mounted once opened, so amounts typed there outlive a
  // look at another tab.
  const [payOpened, setPayOpened] = useState(tab === "pay");
  if (tab === "pay" && !payOpened) setPayOpened(true);
  const [target, setTarget] = useState<PayTarget | null>(null);
  const [payReload, setPayReload] = useState(0);
  const [adding, setAdding] = useState(false);

  const filters: FinanceFilters = useMemo(() => ({ ...narrowing, range, entity }), [narrowing, range, entity]);

  const send = (to: PayTarget extends infer T ? (T extends unknown ? Omit<T, "n"> : never) : never) =>
    setTarget((t) => ({ ...to, n: (t?.n ?? 0) + 1 }) as PayTarget);

  function openSide(side: LedgerSide) {
    if (side === "pay") {
      setOnlyUnset(false);
      setTab("pay");
      return;
    }
    // The line's own rows and nothing narrower left over from before.
    setNarrowing({ ...NOTHING_NARROWED, side });
    setSearchWaiting(false);
    setTab("transactions");
  }

  function setPay() {
    setOnlyUnset(true);
    send({ to: "first-unset" });
    setTab("pay");
  }

  function editPay(row: FinanceRow) {
    setOnlyUnset(false);
    send({ to: "row", key: rowKey(row), instructorId: row.instructor_id ?? "" });
    setTab("pay");
  }

  function added({ instructorId, day }: { instructorId: string; day: string }) {
    setAdding(false);
    const today = localDay(timezone);
    toast.success(manualEntryAdded(day, range, today));
    refreshFigures();
    setPayReload((n) => n + 1);
    // Shown where it is, when it is in the period on screen.
    if (!range || (day >= range.from && day <= range.to)) {
      setOnlyUnset(false);
      send({ to: "instructor", instructorId });
      setTab("pay");
    }
  }

  const [exporting, setExporting] = useState(false);
  /** What Export gives: exactly the rows of the tab on screen, under its filters. */
  const exported: FinanceFilters =
    tab === "transactions" ? filters : tab === "pay" ? { side: "pay", needsPay: onlyUnset, range, entity } : { range, entity };
  async function handleExport() {
    if (!api) return;
    setExporting(true);
    try {
      await downloadFinanceCsv(getPortalToken, timezone, exported);
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't export"));
    } finally {
      setExporting(false);
    }
  }

  const unpriced = overview?.unpriced_count ?? 0;

  return (
    <div>
      <PageHeader
        title="Finance"
        overTabs
        actions={
          <>
            <PeriodSelect value={range} onChange={setRange} />
            {/* Only a studio with two or more Entities has one to choose: with
                one it would narrow nothing. */}
            {showEntityFilter(entities) && (
              <SelectMenu
                ariaLabel="Entity"
                value={entity}
                onChange={setEntity}
                className="sm:w-auto"
                fitOptions
                options={[
                  { value: ALL_ENTITIES, label: "All entities" },
                  ...entityFilterOptions(entities).map((o) => ({ value: o.val, label: o.label })),
                ]}
              />
            )}
            <Button
              type="button"
              variant="secondary"
              disabled={exporting || (tab === "transactions" && (searchWaiting || !rowCount))}
              onClick={() => void handleExport()}
            >
              {exporting && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
              Export CSV
            </Button>
            <Button type="button" onClick={() => setAdding(true)}>
              Add pay entry
            </Button>
          </>
        }
      />

      {entitiesStatus === "failed" && (
        <LoadFailure
          what="the entity list"
          variant="inline"
          detail="The Entity filter is unavailable."
          onRetry={reloadEntities}
          className="mb-4"
        />
      )}

      <TabBar tab={tab} onTab={setTab} unpriced={unpriced} />

      <Panel of="summary" tab={tab}>
        {overview && attention.status !== "loading" ? (
          <Summary
            overview={overview}
            attention={attention}
            onRetryAttention={retryAttention}
            entityName={entityScopeName(entity, entities)}
            onOpenSide={openSide}
            onSetPay={setPay}
          />
        ) : overviewFailed ? (
          <div className={CARD}>
            <LoadFailure what="the period's figures" onRetry={() => loadOverview()} />
          </div>
        ) : (
          <Waiting />
        )}
      </Panel>
      <Panel of="pay" tab={tab}>
        {payOpened && (
          <InstructorPay
            active={tab === "pay"}
            range={range}
            entity={entity}
            onlyUnset={onlyUnset}
            onOnlyUnset={setOnlyUnset}
            target={target}
            reloadKey={payReload}
            onChanged={refreshFigures}
          />
        )}
      </Panel>
      <Panel of="transactions" tab={tab}>
        {tab === "transactions" && (
          <Transactions
            filters={filters}
            narrowing={narrowing}
            onNarrow={setNarrowing}
            onSearchWaiting={setSearchWaiting}
            onRows={setRowCount}
            onEditPay={editPay}
          />
        )}
      </Panel>

      {adding && <ManualEntryDialog onClose={() => setAdding(false)} onCreated={added} />}
    </div>
  );
}

function Waiting() {
  return (
    <div className="flex min-h-96 items-center justify-center text-muted">
      <Loader2 className="h-5 w-5 animate-spin" />
    </div>
  );
}

/* ----------------------------------- Tabs ---------------------------------- */

const tabId = (t: FinanceTab) => `finance-tab-${t}`;
const panelId = (t: FinanceTab) => `finance-panel-${t}`;

function TabBar({ tab, onTab, unpriced }: { tab: FinanceTab; onTab: (t: FinanceTab) => void; unpriced: number }) {
  function onKeyDown(e: React.KeyboardEvent) {
    const at = FINANCE_TABS.indexOf(tab);
    const last = FINANCE_TABS.length - 1;
    const to =
      e.key === "ArrowRight" ? (at === last ? 0 : at + 1)
      : e.key === "ArrowLeft" ? (at === 0 ? last : at - 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? last
      : null;
    if (to === null) return;
    e.preventDefault();
    const next = FINANCE_TABS[to]!;
    onTab(next);
    document.getElementById(tabId(next))?.focus();
  }
  return (
    <div
      role="tablist"
      aria-label="Finance"
      onKeyDown={onKeyDown}
      // Out by the first tab's own margin, so its focus ring is not cut off.
      className="no-scrollbar -ml-2 mb-5 flex gap-6 overflow-x-auto pl-2 shadow-[inset_0_-1px_0_var(--color-border)] sm:mb-6"
    >
      {FINANCE_TABS.map((t) => (
        <button
          key={t}
          type="button"
          role="tab"
          id={tabId(t)}
          aria-selected={t === tab}
          aria-controls={panelId(t)}
          tabIndex={t === tab ? 0 : -1}
          onClick={() => onTab(t)}
          className={cn(
            // The underline is as wide as the words; the focus ring has room around them.
            "relative -mx-2 inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm font-semibold after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
            t === tab ? "text-ink after:bg-accent" : "text-muted hover:text-ink",
          )}
        >
          {TAB_LABEL[t]}
          {t === "pay" && unpriced > 0 && (
            <Badge tone="warning">
              <span aria-hidden>{unpriced}</span>
              <span className="sr-only">, {plural(unpriced, "session")} with no amount</span>
            </Badge>
          )}
        </button>
      ))}
    </div>
  );
}

function Panel({ of, tab, children }: { of: FinanceTab; tab: FinanceTab; children: React.ReactNode }) {
  return (
    <div role="tabpanel" id={panelId(of)} aria-labelledby={tabId(of)} hidden={of !== tab}>
      {children}
    </div>
  );
}
