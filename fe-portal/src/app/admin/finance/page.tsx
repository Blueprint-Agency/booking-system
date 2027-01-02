"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Button, FilterSelect, LoadFailure, PageHeader, PeriodControl, tabPanelProps, UnderlineTabs } from "@/components/ui";
import { presetRange, type DateRange } from "@/lib/date-range";
import { ALL_ENTITIES, showEntityFilter } from "@/lib/entities";
import { answeredElsewhere } from "@/lib/failed-read";
import {
  downloadFinanceCsv,
  entityFilterOptions,
  FINANCE_TABS,
  fetchFinanceAttention,
  fetchFinanceOverview,
  financeErrorMessage,
  parseFinancePeriod,
  parseFinanceTab,
  type FinanceOverview,
  type FinanceTab,
  type LedgerSort,
} from "@/lib/finance";
import { figuresRead, financeSearch, NEEDS_AMOUNT, NO_FILTER, parseReportFilter, toLedger, type ReportFilter, type Showing } from "@/lib/finance-report";
import { figuresMoved, manualEntryAdded } from "@/lib/finance-view";
import { localDay } from "@/lib/local-day";
import { getPortalToken } from "@/lib/portal-auth";
import { useEntities } from "@/lib/use-entities";
import { useRead } from "@/lib/use-read";
import { useWorkspace } from "@/lib/workspace-context";
import { ManualEntryDialog } from "./manual-entry-dialog";
import { NEWEST, Report } from "./report";
import { CARD, Summary } from "./summary";

/**
 * Finance: what the period earned, as a statement, and every sale, refund and
 * session's pay in it, as one list (be/docs/adr/0018-finance-is-a-summary-and-a-report.md).
 *
 * The period and the Entity are what both tabs are about, and sit above them.
 * What narrows the list is on its own tab, under figures it never changes.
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

const TAB_LABEL: Record<FinanceTab, string> = { summary: "Summary", report: "Report" };

function FinanceScreen() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  // Read at first, and again when something else changes it: Back, or a link to
  // this page followed on it. Otherwise the screen owns its state and writes it back.
  const searchParams = useSearchParams();
  const readAddress = useCallback(
    (search: string) => ({
      tab: parseFinanceTab(search),
      range: parseFinancePeriod(search, presetRange(timezone, "month")),
      filter: parseReportFilter(search),
    }),
    [timezone],
  );
  const [initial] = useState(() => readAddress(searchParams.toString()));

  const [tab, setTab] = useState<FinanceTab>(initial.tab);
  const [range, setRange] = useState<DateRange>(initial.range);
  const [entity, setEntity] = useState(ALL_ENTITIES);
  const { entities, status: entitiesStatus, reload: reloadEntities } = useEntities();
  const [filter, setFilter] = useState<ReportFilter>(initial.filter);
  const [sort, setSort] = useState<LedgerSort>(NEWEST);

  // The tab, the period and the filters live in the address bar, so a bell link
  // opens on them and a reload keeps them. After commit, not in an updater:
  // Next patches `replaceState` to update its Router.
  const written = useRef<string | null>(null);
  useEffect(() => {
    written.current = financeSearch({ tab, range, filter });
    window.history.replaceState(null, "", written.current);
  }, [tab, range, filter]);
  // Our own writes come back round as `searchParams`, some after the next: the
  // address bar is what says whether anybody else has written since.
  // Back pressed at once is heard from the browser itself: Next folds it into the
  // step it undoes, and `searchParams` never changes.
  useEffect(() => {
    function follow() {
      const search = window.location.search;
      if (written.current === null || search === written.current) return;
      const to = readAddress(search);
      setTab(to.tab);
      setRange(to.range);
      setFilter(to.filter);
    }
    follow();
    window.addEventListener("popstate", follow);
    return () => window.removeEventListener("popstate", follow);
  }, [searchParams, readAddress]);

  // Only the newest read may land: a slow answer for the period just left must
  // not be drawn under the one now shown. Null while there is none, and its
  // figures null when they could not be read.
  const period = `${JSON.stringify(range)}|${entity}`;
  const [read, setRead] = useState<{ period: string; figures: FinanceOverview | null } | null>(null);
  const overview = read?.period === period ? read.figures : null;
  const overviewFailed = read?.period === period && read.figures === null;
  const latest = useRef(0);
  /** The figures on screen, for the next answer to be told apart from. */
  const shown = useRef<FinanceOverview | null>(null);
  /** Pay was changed here, and the figures it moved are still to come. */
  const moved = useRef(false);
  const [said, setSaid] = useState("");
  const loadOverview = useCallback(
    async (behind = false) => {
      if (!api) return;
      const seq = ++latest.current;
      if (!behind) {
        shown.current = null;
        moved.current = false;
        setSaid("");
      }
      setRead((was) => (behind && was?.figures ? was : null));
      try {
        const figures = await fetchFinanceOverview(api, timezone, range, entity);
        if (seq !== latest.current) return;
        setSaid(moved.current ? figuresMoved(shown.current, figures) : "");
        moved.current = false;
        shown.current = figures;
        setRead({ period, figures });
      } catch (err) {
        if (seq !== latest.current || answeredElsewhere(err)) return;
        // Figures from before a change just made are not left standing as if after it.
        shown.current = null;
        moved.current = false;
        setSaid("");
        setRead({ period, figures: null });
      }
    },
    [api, timezone, range, entity, period],
  );
  const [reportReload, setReportReload] = useState(0);
  const showing = useRef<Showing | null>(null);
  useEffect(() => {
    const now = { of: loadOverview, tab, filter, added: reportReload };
    const how = figuresRead(showing.current, now);
    showing.current = now;
    if (how) void loadOverview(how === "behind");
  }, [loadOverview, tab, filter, reportReload]);
  // A save may answer after the period moved on: it refreshes the one now shown.
  const refresh = useRef(loadOverview);
  useEffect(() => {
    refresh.current = loadOverview;
  }, [loadOverview]);
  const refreshFigures = useCallback(() => void refresh.current(true), []);
  const payChanged = useCallback(() => {
    moved.current = true;
    setSaid("");
    refreshFigures();
  }, [refreshFigures]);

  const { read: attention, retry: retryAttention } = useRead("finance-attention", fetchFinanceAttention, {
    scope: "finance-attention",
  });

  const [focusFirst, setFocusFirst] = useState(false);
  const focused = useCallback(() => setFocusFirst(false), []);
  // Report stays mounted once opened, so what is typed there outlives a look at Summary.
  const [reportOpened, setReportOpened] = useState(tab === "report");
  if (tab === "report" && !reportOpened) setReportOpened(true);
  const [reportReady, setReportReady] = useState(false);
  const [adding, setAdding] = useState(false);

  /** A line's own rows, and nothing narrower left over from before. */
  function open(to: Partial<ReportFilter>) {
    const next = { ...NO_FILTER, ...to };
    // A place of its own in the browser's history, so Back returns to the summary.
    window.history.pushState(null, "", financeSearch({ tab: "report", range, filter: next }));
    setFilter(next);
    setSort(NEWEST);
    setFocusFirst(to.show === NEEDS_AMOUNT);
    setTab("report");
    window.scrollTo({ top: 0 });
  }

  function added({ instructorId, day }: { instructorId: string; day: string }) {
    setAdding(false);
    toast.success(manualEntryAdded(day, range, localDay(timezone)));
    moved.current = true;
    setSaid("");
    // Shown where it is, when it is in the period on screen.
    if (!range || (day >= range.from && day <= range.to)) setFilter({ ...NO_FILTER, show: "pay", by: instructorId });
    // The list and the figures are both read again for it.
    setReportReload((n) => n + 1);
  }

  const [exporting, setExporting] = useState(false);
  /** Exactly the rows listed, in the order they stand in. */
  async function handleExport() {
    if (!api) return;
    setExporting(true);
    try {
      await downloadFinanceCsv(getPortalToken, timezone, { ...toLedger(filter), sort, range, entity });
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't export"));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      <PageHeader title="Finance" overTabs />
      <UnderlineTabs
        id="finance"
        label="Finance"
        value={tab}
        onChange={setTab}
        onPage
        tabs={FINANCE_TABS.map((t) => ({ value: t, label: TAB_LABEL[t] }))}
      />

      <div className="flex flex-wrap items-center gap-2.5 py-4 md:py-5">
        <PeriodControl value={range} onChange={setRange} />
        {/* Only a studio with two or more has one to choose: with one it would narrow nothing. */}
        {showEntityFilter(entities) && (
          <div className="min-w-32 flex-1 md:flex-none">
            <FilterSelect
              label="Entity"
              value={entity}
              onChange={setEntity}
              rest={ALL_ENTITIES}
              options={entityFilterOptions(entities)}
            />
          </div>
        )}
        {tab === "report" && (
          <div className="contents md:ml-auto md:flex md:gap-2.5">
            <Button type="button" variant="secondary" className="max-md:min-w-32 max-md:flex-1" disabled={exporting || !reportReady} onClick={() => void handleExport()}>
              {exporting ? "Exporting…" : "Export CSV"}
            </Button>
            <Button type="button" className="max-md:w-full max-md:min-w-0 max-md:whitespace-normal" onClick={() => setAdding(true)}>
              Adjust instructor pay
            </Button>
          </div>
        )}
      </div>

      {entitiesStatus === "failed" && (
        <LoadFailure what="the entities" variant="inline" detail="Showing all of them." onRetry={reloadEntities} className="mb-4" />
      )}

      <p role="status" className="sr-only">
        {said}
      </p>

      <div {...tabPanelProps("finance", "report")} hidden={tab !== "report"}>
        {reportOpened && (
          <Report
            active={tab === "report"}
            range={range}
            entity={entity}
            filter={filter}
            onFilter={setFilter}
            sort={sort}
            onSort={setSort}
            overview={overview}
            overviewFailed={overviewFailed}
            onRetryOverview={() => loadOverview()}
            focusFirst={focusFirst}
            onFocused={focused}
            reloadKey={reportReload}
            nameOf={(id) => overview?.by_instructor.find((i) => i.instructor_id === id)?.instructor_name}
            onChanged={payChanged}
            onReread={refreshFigures}
            onReady={setReportReady}
          />
        )}
      </div>
      <div {...tabPanelProps("finance", "summary")} hidden={tab !== "summary"}>
        {overview && attention.status !== "loading" ? (
          <Summary overview={overview} attention={attention} onRetryAttention={retryAttention} onOpen={open} />
        ) : overviewFailed ? (
          <div className={CARD}>
            <LoadFailure what="the period's figures" onRetry={() => loadOverview()} />
          </div>
        ) : (
          <Waiting />
        )}
      </div>

      {adding && <ManualEntryDialog instructorId={filter.show === "pay" ? filter.by : ""} onClose={() => setAdding(false)} onCreated={added} />}
    </div>
  );
}

function Waiting() {
  return (
    <div className="flex min-h-96 items-center justify-center text-muted">
      <Loader2 aria-label="Loading" className="h-5 w-5 animate-spin" />
    </div>
  );
}
