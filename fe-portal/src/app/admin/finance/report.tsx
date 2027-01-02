"use client";

/**
 * Finance's second tab: every sale, refund and session's pay in the period, in
 * one table. A row opens to the rest of it underneath.
 *
 * Two things it must never do, both easy to do by accident:
 *
 *   1. Total anything. The card of figures is the summary's, of the whole period
 *      whatever is listed, and the line over the list is the backend's, of every
 *      filtered row; the list is paged, and a page's total would quietly answer
 *      a different question than the one asked.
 *   2. Decide which rows are editable. `row.editable` says so. A purchase or a
 *      refund is the payment provider's record, and is only ever read here.
 *
 * Nor does it order the rows: the backend does, so the export is in the order
 * on screen.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ProcessedByValue, useProcessors } from "@/components/sales/processed-by";
import {
  Cell,
  ColumnHead,
  DataTable,
  DEFAULT_PAGE_SIZE,
  FilterBar,
  FilterSelect,
  ListCount,
  LoadFailure,
  NARROW,
  PAGE_SIZES,
  Pagination,
  SearchField,
  TableCard,
  TableHead,
  TableRow,
} from "@/components/ui";
import { NewTabLink } from "@/components/ui/new-tab-link";
import { fetchActiveLocations, type CatalogLocation } from "@/lib/catalog";
import type { DateRange } from "@/lib/date-range";
import { answeredElsewhere, loadError, type LoadError } from "@/lib/failed-read";
import {
  deleteManualEntry,
  fetchFinance,
  financeErrorMessage,
  financeNeedsReload,
  NO_ENTITY_LABEL,
  type FinanceOverview,
  type FinanceResponse,
  type FinanceRow,
  type LedgerSort,
  type LedgerSortKey,
} from "@/lib/finance";
import {
  locationOptions,
  narrowedBy,
  narrowTo,
  NEEDS_AMOUNT,
  NO_FILTER,
  paidOptions,
  staffOptions,
  toLedger,
  unlisted,
  unsetCount,
  WHAT_OPTIONS,
  whatOf,
  type ReportFilter,
} from "@/lib/finance-report";
import {
  amountOf,
  cameBack,
  customerHref,
  inPlace,
  itemHref,
  pageShown,
  paidLine,
  paidThroughText,
  paidWhere,
  paidWith,
  pastMonthNotice,
  plural,
  rowKey,
  signedSgd,
  staffHref,
  staffLine,
  staffOf,
  staffRole,
  typeOf,
  whatFor,
  whenOf,
} from "@/lib/finance-view";
import { localDay } from "@/lib/local-day";
import { fetchSaleDetails, type SaleDetails } from "@/lib/processed-by";
import { useRowBusy } from "@/lib/use-busy";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { PayAmount, PayHistory, type PayDrafts } from "./pay-amount";
import { CARD, needsAmount, NotIncluded, noFeeRecorded } from "./summary";

/** Date, customer, item, who sold or taught it and the amount; the type and how it was paid have columns where there is room. */
const COLUMNS = cn(
  "@[640px]:grid-cols-[4.5rem_minmax(0,1.2fr)_minmax(0,1.3fr)_minmax(0,1fr)_9rem]",
  "@[940px]:grid-cols-[4.5rem_minmax(0,1.2fr)_minmax(0,1.5fr)_6.5rem_7.5rem_minmax(0,1fr)_9rem]",
  "@[1100px]:grid-cols-[4.5rem_minmax(0,1.2fr)_minmax(0,1.4fr)_8rem_9rem_minmax(0,1fr)_9rem]",
);
/** A cell with a column of its own only where there are all of them. */
const ROOMY = "hidden @[940px]:block";
const COLUMN = "hidden @[640px]:block";
/** Beside a box 36px high, a line of text stands at its middle; and a figure ends where the box's do. */
const TEXT = "@[640px]:pt-2 @[640px]:pointer-coarse:pt-3";

/** What a list opens with: its first page at any size, and the next three at the usual one. */
const FIRST_ROWS = Math.max(...PAGE_SIZES);

const NEWEST: LedgerSort = { by: "date", down: true };
/** Figures and dates start at the most; words at A. */
const startsDown = (by: LedgerSortKey) => by === "date" || by === "amount";

export function Report({
  active,
  range,
  entity,
  filter,
  onFilter,
  sort,
  onSort,
  overview,
  overviewFailed,
  onRetryOverview,
  focusFirst,
  onFocused,
  reloadKey,
  nameOf,
  onChanged,
  onReread,
  onReady,
}: {
  /** Whether this tab is the one shown. It stays mounted, so what is typed outlives a look at another, and reads only while it is. */
  active: boolean;
  range: DateRange;
  entity: string;
  filter: ReportFilter;
  onFilter: Dispatch<SetStateAction<ReportFilter>>;
  sort: LedgerSort;
  onSort: (sort: LedgerSort) => void;
  /** The summary's figures, of the whole period and Entity whatever the filter; null until they are read. */
  overview: FinanceOverview | null;
  overviewFailed: boolean;
  onRetryOverview: () => void;
  /** Somebody came here to fill in amounts: the first box takes the cursor, once. */
  focusFirst: boolean;
  onFocused: () => void;
  /** Bumped when an entry was added. */
  reloadKey: number;
  /** An instructor's name, for a filter on one who is in no list of staff. */
  nameOf: (staffId: string) => string | undefined;
  /** An amount was stored or an entry deleted, so the summary's figures have moved. */
  onChanged: () => void;
  /** Try again is reading the list, and the figures are not to be older than it. */
  onReread: () => void;
  /** Whether the list answers the filter, and has rows: what Export would give. */
  onReady: (ready: boolean) => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const today = localDay(timezone);
  // A row's date has its year only where the period, which is over the list, is of more than one.
  const year = range && range.from.slice(0, 4) === range.to.slice(0, 4) ? range.to : today;

  const { read: locations, retry: retryLocations } = useRead<CatalogLocation[]>("finance-locations", fetchActiveLocations, {
    scope: "finance-lists",
  });
  const { read: processors, retry: retryProcessors } = useProcessors();

  // What a reading answers. Another period or Entity starts over; another
  // filter or order leaves the last list up, dimmed, until the new one is in.
  const period = `${JSON.stringify(range)}|${entity}`;
  const asked = `${period}|${JSON.stringify(filter)}|${sort.by}|${sort.down}`;
  const narrowed = narrowedBy(filter) > 0;
  const [loaded, setLoaded] = useState<{ period: string; asked: string; narrowed: boolean; answer: FinanceResponse } | null>(null);
  const [error, setError] = useState<LoadError | null>(null);
  // Set when a reading behind the list failed: the rows still show, and say so.
  const [stale, setStale] = useState(false);
  /** The page asked for, when the rest of the rows it needs could not be read. */
  const [unturned, setUnturned] = useState<number | null>(null);
  const data = loaded?.period === period ? loaded.answer : null;
  const current = loaded?.asked === asked;
  /**
   * Rows given an amount while only those without are shown: they stay, to be
   * seen and undone. A ref, read when an answer lands: amounts are typed faster
   * than they save, and each save must keep the ones before it.
   */
  const justSet = useRef<ReadonlySet<string>>(new Set());
  const [drafts] = useState<PayDrafts>(() => new Map());

  // Only the newest read may land: a slow answer for the filters just left must
  // not be drawn under the ones now shown.
  const latest = useRef(0);
  /** What the list on screen answers; null while there is none, a first read that failed included. */
  const have = useRef<string | null>(null);
  // The page remembers what it was chosen for: any other list reads from page one.
  const [paged, setPaged] = useState({ asked, page: 1 });
  /** A page whose rows are on their way, and the one on screen until then. A ref: whichever read is the newest settles it. */
  const wanted = useRef<{ asked: string; page: number; from: number } | null>(null);
  const load = useCallback(
    async ({ fresh = false }: { fresh?: boolean } = {}) => {
      // A list not seen yet opens on its first pages. Asked for again, it is read whole.
      const first = have.current === asked ? undefined : FIRST_ROWS;
      // The same question again is read behind the rows, and leaves each where it is.
      const same = !fresh && have.current === asked;
      if (!api) return;
      const seq = ++latest.current;
      setStale(false);
      setUnturned(null);
      setError(null);
      try {
        const answer = await fetchFinance(api, timezone, { ...toLedger(filter), sort, range, entity }, first);
        if (seq !== latest.current) return;
        setLoaded((was) => ({
          period,
          asked,
          narrowed,
          answer: same && was?.asked === asked ? { ...answer, rows: inPlace(was.answer.rows, answer.rows, justSet.current) } : answer,
        }));
        have.current = asked;
        wanted.current = null;
        if (first) setPaged({ asked, page: 1 });
      } catch (err) {
        if (seq !== latest.current) return;
        // Back to the page on screen: still asked for, the other would turn up
        // by itself with the next read, under somebody typing.
        const turn = wanted.current?.asked === asked ? wanted.current : null;
        wanted.current = null;
        if (turn) setPaged({ asked, page: turn.from });
        // A `401` or maintenance is answered by the sign-in and the maintenance screen.
        if (answeredElsewhere(err)) return;
        if (same) return turn ? setUnturned(turn.page) : setStale(true);
        have.current = null;
        setError(loadError(err));
      }
    },
    [api, timezone, filter, sort, range, entity, period, asked, narrowed],
  );
  // Read on coming to the tab, too. A row just added takes its own place in the order.
  const added = useRef(reloadKey);
  useEffect(() => {
    if (!active) return;
    void load({ fresh: added.current !== reloadKey });
    added.current = reloadKey;
  }, [active, load, reloadKey]);
  // Text that is no amount was refused on the way out of its box, and nobody is left looking at it.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active && drafts.size > 0) {
      toast.warning(`${plural(drafts.size, "pay amount")} not saved. ${drafts.size === 1 ? "It is" : "They are"} still in Report.`, { duration: 12000 });
    }
    wasActive.current = active;
  }, [active, drafts]);
  // A save may answer after the filter moved on: it reads again for the one now shown.
  const reload = useRef(load);
  useEffect(() => {
    reload.current = load;
  }, [load]);

  const ready = current && !error && (data?.rows.length ?? 0) > 0;
  useEffect(() => onReady(ready), [onReady, ready]);

  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const rows = data?.rows ?? [];
  const count = data?.row_count ?? rows.length;
  const askedPage = Math.min(paged.asked === asked ? paged.page : 1, Math.max(1, Math.ceil(count / pageSize)));
  const page = pageShown({ asked: askedPage, pageSize, held: rows.length, count });
  const visible = rows.slice((page - 1) * pageSize, page * pageSize);
  /** Waiting for a page past those the list opened with: it turns when the rest is in. */
  const turning = askedPage > page;

  const [opened, setOpened] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusFirst || !active || !current) return;
    onFocused();
    const box = list.current?.querySelector<HTMLElement>('[data-unset="true"] input');
    box?.focus({ preventScroll: true });
    box?.scrollIntoView({ block: "center" });
  }, [focusFirst, active, current, onFocused]);

  function turnTo(n: number) {
    // Said here and not by disabling the arrows, which would throw the focus away.
    if (turning) return;
    if (pageShown({ asked: n, pageSize, held: rows.length, count }) < n) {
      // Another list is on its way in place of this one.
      if (!current) return;
      wanted.current = { asked, page: n, from: page };
      void load();
    }
    setPaged({ asked, page: n });
    list.current?.scrollIntoView({ block: "nearest" });
  }

  function narrow(patch: Partial<ReportFilter>) {
    justSet.current = new Set();
    onFilter((f) => ({ ...f, ...patch }));
  }
  const search = useCallback((q: string) => onFilter((f) => (f.q === q ? f : { ...f, q })), [onFilter]);

  function stored(row: FinanceRow, amount: number | null) {
    const key = rowKey(row);
    justSet.current = new Set(justSet.current).add(key);
    const now = { pay_sgd: amount, unpriced: amount === null && row.pay_kind !== "manual" };
    setLoaded((l) => l && { ...l, answer: { ...l.answer, rows: l.answer.rows.map((r) => (rowKey(r) === key ? { ...r, ...now } : r)) } });
    void reload.current();
    onChanged();
  }

  function gone(why: string) {
    toast.error(why);
    void reload.current();
    onChanged();
  }

  const { run: runRemove } = useRowBusy();
  async function remove(row: FinanceRow) {
    if (!api) return;
    try {
      await deleteManualEntry(api, row.id);
      toast.success("Entry deleted");
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't delete"));
      if (!financeNeedsReload(err)) return;
    }
    // One changed a moment ago is kept on the list, but not once it is gone.
    justSet.current = new Set([...justSet.current].filter((key) => key !== rowKey(row)));
    onChanged();
    await reload.current();
  }

  function again() {
    onReread();
    return load();
  }
  const card = useRef<HTMLDivElement>(null);
  function figuresAgain() {
    // The button goes as the reading starts: the card it stood in keeps the focus.
    card.current?.focus({ preventScroll: true });
    onRetryOverview();
  }

  const onlyUnset = filter.show === NEEDS_AMOUNT;
  const selects = [whatOf(filter), filter.paid, filter.by, filter.location].filter(Boolean).length;
  // Narrowed by what is no choice of the dropdowns, a line of Summary or an older address: each reads it all the same.
  const other = unlisted(filter);
  const toSet = unsetCount(overview?.unpriced_count, filter, current ? data?.unpriced_count : undefined);
  const edited = new Set((data?.edited_pay ?? []).map((e) => `${e.pay_kind}:${e.id}:${e.instructor_id}`));
  const pastMonth = (data?.lists?.pay ?? rows.some((r) => r.editable)) ? pastMonthNotice(range, today) : null;
  const head = (by: LedgerSortKey, label: string, className?: string, end?: boolean) => (
    <ColumnHead
      className={className}
      end={end}
      sorted={sort.by === by ? (sort.down ? "descending" : "ascending") : "none"}
      onSort={() => onSort({ by, down: sort.by === by ? !sort.down : startsDown(by) })}
    >
      {label}
    </ColumnHead>
  );

  return (
    <div className="space-y-3">
      <div className="mb-part space-y-3 md:mb-6">
        <div
          ref={card}
          role="group"
          aria-label="The period's figures"
          tabIndex={-1}
          className="rounded-xl outline-none focus-visible:rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {overviewFailed ? (
            <div className={CARD}>
              <LoadFailure what="the period's figures" onRetry={figuresAgain} />
            </div>
          ) : (
            <PeriodFigures overview={overview} />
          )}
        </div>
        {((toSet ?? 0) > 0 || onlyUnset) && (
          <NotIncluded words={toSet ? `${needsAmount(toSet)}. Not in the totals yet.` : toSet === 0 ? "Every session has an amount." : "Only sessions that need an amount."}>
            <button
              type="button"
              onClick={() => narrow(onlyUnset ? { show: "" } : { ...NO_FILTER, show: NEEDS_AMOUNT })}
              className="shrink-0 rounded font-semibold underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {onlyUnset ? "Show everything" : "Show them"}
            </button>
          </NotIncluded>
        )}
        {(overview?.stripe_fees_missing ?? 0) > 0 && <NotIncluded words={noFeeRecorded(overview!.stripe_fees_missing)} />}
      </div>

      <FilterBar
        on={selects}
        search={<SearchField label="Search the report" placeholder="Search customer, instructor or item" value={filter.q} onSearch={search} />}
      >
        <FilterSelect
          label="Show"
          value={whatOf(filter)}
          onChange={(value) => narrow(narrowTo(value))}
          options={WHAT_OPTIONS}
          unlisted={other.what ?? undefined}
          search={false}
        />
        {/* A sale paid two ways is under both, and only its own part is counted in each. */}
        <FilterSelect
          label="Paid with"
          value={filter.paid}
          onChange={(paid) => narrow({ paid })}
          options={paidOptions(data?.card_outside, filter.paid)}
          unlisted={other.paid ?? undefined}
          search={false}
        />
        {/* A refund goes with the sale it returned, and instructor pay with the instructor. */}
        <FilterSelect
          label="Staff"
          value={filter.by}
          onChange={(by) => narrow({ by })}
          options={staffOptions(processors.status === "loaded" ? processors.data : [], filter.by, nameOf)}
        />
        <FilterSelect
          label="Location"
          value={filter.location}
          onChange={(location) => narrow({ location })}
          options={locationOptions(locations.status === "loaded" ? locations.data : [])}
        />
      </FilterBar>
      {processors.status === "failed" && (
        <LoadFailure what="your staff" variant="inline" detail="The Staff filter is incomplete." onRetry={retryProcessors} />
      )}
      {locations.status === "failed" && (
        <LoadFailure what="the locations" variant="inline" detail="The Location filter is incomplete." onRetry={retryLocations} />
      )}
      {stale && <LoadFailure what="the latest amounts" variant="inline" onRetry={again} />}

      <div>
        <ListCount busy={data !== null && !error && !current} onClear={narrowed ? () => narrow(NO_FILTER) : undefined}>
          {data && !error && <Listed data={data} count={count} narrowed={loaded!.narrowed} />}
        </ListCount>
        {pastMonth && <p className="text-xs text-muted">{pastMonth}</p>}
      </div>

      {/* A list that failed to load is never drawn as "Nothing in this period". */}
      {error ? (
        <TableCard>
          <LoadFailure what="the report" detail={error.detail} onRetry={again} />
        </TableCard>
      ) : !data ? (
        <div className="flex justify-center py-16 text-muted">
          <Loader2 aria-label="Loading" className="h-5 w-5 animate-spin" />
        </div>
      ) : (
        <div ref={list} aria-busy={!current || turning} className={cn("transition-opacity", (!current || turning) && "opacity-60")}>
          <TableCard>
            {rows.length === 0 ? (
              <p className="px-4 py-10 text-center text-sm text-muted">
                {onlyUnset && narrowedBy(filter) === 1 ? "Every session has an amount" : narrowed ? "Nothing matches these filters" : "Nothing in this period"}
              </p>
            ) : (
              <>
                <DataTable label="Report">
                  <TableHead columns={COLUMNS}>
                    {head("date", "Date")}
                    {head("customer", "Customer")}
                    {head("item", "Item")}
                    {head("type", "Type", "@max-[940px]:hidden")}
                    {head("method", "Paid with", "@max-[940px]:hidden")}
                    {head("conducted_by", "Staff")}
                    {head("amount", "Amount", "pr-3", true)}
                  </TableHead>
                  {/* About to be another page's rows: nothing can be typed in these. */}
                  <div role="rowgroup" inert={turning}>
                    {visible.map((r) => {
                      const key = rowKey(r);
                      return (
                        <ReportRow
                          key={key}
                          row={r}
                          year={year}
                          open={opened === key}
                          onToggle={() => setOpened((o) => (o === key ? null : key))}
                          edited={edited.has(`${r.pay_kind}:${r.id}:${r.instructor_id}`)}
                          pay={{ drafts, onlyUnset, onStored: stored, onGone: gone }}
                          onDelete={() =>
                            void runRemove(r.id, () => remove(r), {
                              title: "Delete this entry?",
                              body: "This cannot be undone.",
                              action: "Delete",
                            })
                          }
                          onProcessedBy={() => {
                            // The list, its figures and who the filter offers follow.
                            void load();
                            retryProcessors();
                          }}
                        />
                      );
                    })}
                  </div>
                </DataTable>
                {unturned !== null && (
                  <LoadFailure
                    what="the rest of the report"
                    variant="inline"
                    className="m-3"
                    onRetry={() => {
                      // This button goes with its message, and the focus would go with it.
                      list.current?.querySelector<HTMLElement>('button[aria-label="Next page"]')?.focus();
                      turnTo(unturned);
                    }}
                  />
                )}
                <Pagination
                  page={page}
                  pageSize={pageSize}
                  total={count}
                  onPageChange={turnTo}
                  onPageSizeChange={(n) => {
                    wanted.current = null;
                    // Its number is of pages of the size just left.
                    setUnturned(null);
                    setPageSize(n);
                    setPaged({ asked, page: 1 });
                  }}
                  noun="transactions"
                />
              </>
            )}
          </TableCard>
        </div>
      )}
    </div>
  );
}

export { NEWEST };

/**
 * The whole period's figures, the summary's own by the same names: a list down to
 * the table's first width, a row of four from it. Before they are read each has
 * its place, empty, so the card is as tall then as after. What they leave out is
 * said under it once they are read, and does move the list down.
 */
function PeriodFigures({ overview }: { overview: FinanceOverview | null }) {
  const figures: [label: string, sgd: number | undefined][] = [
    ["Revenue", overview?.revenue_sgd],
    ["Instructor pay", overview?.instructor_pay_sgd],
    ["Stripe fees", overview?.stripe_fees_sgd],
    ["Profit", overview?.profit_sgd],
  ];
  return (
    <div className="@container">
      <dl aria-busy={!overview} className={cn(CARD, "px-4 py-1 @[640px]:grid @[640px]:grid-cols-4 @[640px]:p-0")}>
        {figures.map(([label, sgd]) => (
          <div
            key={label}
            className={cn(
              "group flex items-baseline justify-between gap-4 py-2 last:mt-1 last:border-t last:border-border last:py-2.5",
              "@[640px]:block @[640px]:border-warm @[640px]:px-3.5 @[640px]:py-4 @[640px]:not-first:border-l @[640px]:last:mt-0 @[640px]:last:border-t-0 @[640px]:last:border-warm @[640px]:last:py-4 @[940px]:px-5.5",
            )}
          >
            <dt className="text-sm text-muted @max-[640px]:group-last:font-semibold @max-[640px]:group-last:text-ink">{label}</dt>
            {/* Beside the open menu a cell is narrow: a figure of seven digits still stands on one line. */}
            <dd className="whitespace-nowrap text-sm font-semibold tabular-nums text-ink group-last:text-base @[640px]:mt-1 @[640px]:text-base @[940px]:text-title @[940px]:group-last:text-title">
              {sgd === undefined ? <span aria-hidden className="inline-block w-20 rounded-sm bg-warm">&nbsp;</span> : signedSgd(sgd)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * How many are listed and, of a narrowed list, its own figures: only those it
 * holds, and no Profit, which is the whole studio's.
 */
function Listed({ data, count, narrowed }: { data: FinanceResponse; count: number; narrowed: boolean }) {
  const sales = data.lists?.sales ?? data.rows.some((r) => r.pay_kind === null && r.kind !== "fee");
  const pay = data.lists?.pay ?? data.rows.some((r) => r.pay_kind !== null);
  return (
    <>
      <span>{plural(count, "transaction")}</span>
      {narrowed && sales && <Figure label="Revenue" sgd={data.revenue_sgd} />}
      {narrowed && pay && <Figure label="Instructor pay" sgd={data.instructor_pay_sgd} />}
      {narrowed && data.stripe_fees_sgd > 0 && <Figure label="Stripe fees" sgd={data.stripe_fees_sgd} />}
    </>
  );
}

const Figure = ({ label, sgd }: { label: string; sgd: number }) => (
  <span>
    {label} <span className="font-semibold tabular-nums text-ink">{signedSgd(sgd)}</span>
  </span>
);

/* ----------------------------------- Rows ---------------------------------- */

/** A refund is red while the money is gone; one that came back is not. */
const isGone = (row: FinanceRow) => row.kind === "refund" && !cameBack(row);

function ReportRow({
  row,
  year,
  open,
  onToggle,
  edited,
  pay,
  onDelete,
  onProcessedBy,
}: {
  row: FinanceRow;
  /** A day of the year that goes without saying. */
  year: string;
  open: boolean;
  onToggle: () => void;
  edited: boolean;
  pay: Pick<React.ComponentProps<typeof PayAmount>, "drafts" | "onlyUnset" | "onStored" | "onGone">;
  onDelete: () => void;
  onProcessedBy: () => void;
}) {
  const timezone = useStudioZone();
  const when = whenOf(timezone, row, year);
  const isPay = row.pay_kind !== null;
  const item = whatFor(row);
  const type = typeOf(row);
  const by = staffOf(row);
  const byLine = staffLine(row);
  const amount = amountOf(row);
  const off = row.discount_sgd ?? 0;
  const name = row.user_name ?? (row.kind === "fee" ? "Stripe" : "No name");
  const muted = row.processed_by?.by === "not_set";
  const linked = (href: string | null, text: React.ReactNode) => (href ? <NewTabLink href={href}>{text}</NewTabLink> : text);
  const itemName = linked(itemHref(row), item ?? type);
  const customer = customerHref(row);
  return (
    <>
      <TableRow
        columns={COLUMNS}
        data-unset={row.unpriced}
        className={cn("relative", row.unpriced ? "bg-warning/[0.06]" : open ? "bg-paper" : "hover:bg-paper/60")}
      >
        <Cell className={cn(COLUMN, TEXT, "text-muted")}>{when.day}</Cell>
        <Cell className={TEXT}>
          <div className="flex max-w-full items-start gap-1.5">
            <button
              type="button"
              data-compact
              aria-expanded={open}
              aria-label={isPay ? `${byLine ?? name}, ${item ?? type}, ${when.day}` : name}
              onClick={onToggle}
              // Pressed anywhere on the row but on what acts by itself.
              className="flex max-w-full items-start gap-1.5 text-left font-semibold text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent"
            >
              <ChevronRight
                aria-hidden
                className={cn("mt-0.5 h-4 w-4 shrink-0 text-muted transition-transform motion-reduce:transition-none", open && "rotate-90")}
              />
              {/* An instructor is no customer: where there are columns, their name is under Staff. */}
              {!customer && <span className={cn("min-w-0 break-words", isPay && NARROW)}>{isPay ? (byLine ?? name) : name}</span>}
              {isPay && <span className={cn(COLUMN, "font-normal text-muted")}>–</span>}
            </button>
            {customer && <span className="min-w-0 font-semibold text-ink">{linked(customer, name)}</span>}
          </div>
          {/* Far enough under the name that pressing one link never meets the other. */}
          <span className={cn(NARROW, "mt-2 block pl-[22px] text-xs text-muted")}>
            <span className="block break-words">
              {itemName}
              {item && type !== item && `, ${type}`}
            </span>
            <span className="block break-words">{[when.day, paidLine(row) ?? row.location_name].filter(Boolean).join(", ")}</span>
            {!isPay && byLine && <span className="block break-words">{byLine}</span>}
          </span>
        </Cell>
        <Cell className={cn(COLUMN, TEXT)}>
          {itemName}
          <span className="block text-xs text-muted @[940px]:hidden">{[item && type, paidLine(row)].filter(Boolean).join(", ")}</span>
        </Cell>
        <Cell className={cn(ROOMY, TEXT, "text-muted")}>{type}</Cell>
        <Cell className={cn(ROOMY, TEXT, "text-muted")}>
          {paidWith(row) ?? "–"}
          {paidWhere(row) && <span className="block text-xs">{paidWhere(row)}</span>}
        </Cell>
        <Cell className={cn(COLUMN, TEXT, muted && "text-muted")}>{by ? linked(staffHref(row), by) : "–"}</Cell>
        {/* Over the row's own press. */}
        <Cell end className={cn(row.editable && "relative z-10")}>
          {row.editable ? (
            <PayAmount {...pay} row={row} what={`${item ?? type}, ${name}, ${when.day}`} />
          ) : (
            <div className={cn(TEXT, "@[640px]:pr-3")}>
              <span className={cn("whitespace-nowrap font-semibold", isGone(row) && "text-error")}>
                {amount === null ? "–" : signedSgd(amount)}
              </span>
              {row.kind !== "refund" && row.refunded ? (
                <span className="block text-xs text-error">Refunded</span>
              ) : row.complimentary ? (
                // Given, never sold: said so, or a real price against S$0 reads as a sale discounted to nothing.
                <span className="block text-xs text-muted">Free</span>
              ) : off > 0 ? (
                <span className="block whitespace-nowrap text-xs text-muted">{signedSgd(off)} off</span>
              ) : null}
            </div>
          )}
        </Cell>
      </TableRow>
      {open && (
        <div role="row">
          <div role="cell" className="bg-paper px-4 pb-4 pl-[38px] pt-1 @[640px]:px-6 @[640px]:pl-[7.9rem]">
            <Details row={row} edited={edited} time={when.time} onDelete={onDelete} onProcessedBy={onProcessedBy} />
          </div>
        </div>
      )}
    </>
  );
}

function Details({
  row,
  edited,
  time,
  onDelete,
  onProcessedBy,
}: {
  row: FinanceRow;
  edited: boolean;
  time: string | null;
  onDelete: () => void;
  onProcessedBy: () => void;
}) {
  const processed = row.processed_by;
  // A refund says who sold what it returned; who confirmed the money is on the sale.
  const ownSale = processed && row.kind !== "refund" && row.kind !== "fee" ? processed : null;
  const { read: details, retry } = useRead<SaleDetails>(`sale-details:${ownSale?.sale.id}`, (api) => fetchSaleDetails(api, ownSale!), {
    enabled: ownSale !== null,
    scope: "finance-sale-details",
  });
  const known = details.status === "loaded" ? details.data : null;
  const isPay = row.pay_kind !== null;
  const through = paidThroughText(row);
  const fee = row.stripe_fee_sgd ?? null;
  const facts: [string, React.ReactNode][] = [
    ["Type", typeOf(row)],
    ["Time", time],
    ["Location", row.unattributed ? "No location" : row.location_name],
    ["Entity", row.entity_name ?? NO_ENTITY_LABEL],
    [
      "Receipt",
      row.receipt && (
        <NewTabLink href={`/admin/receipts/${row.receipt.id}`}>{row.receipt.number}</NewTabLink>
      ),
    ],
    ["Paid with", paidLine(row)],
    ["Paid through", through],
    ["List price", row.list_price_sgd !== null && signedSgd(row.list_price_sgd)],
    ["Discount", row.discount_sgd ? signedSgd(0 - row.discount_sgd) : null],
    ["Promo code", row.promo_code],
    ["Stripe fee", fee !== null ? signedSgd(fee) : row.stripe_fees_missing ? "Not recorded" : null],
    ["You receive", fee !== null && through === "Through Stripe" && !row.stripe_fees_missing && (row.paid_sgd ?? 0) > 0 && signedSgd((Math.round(row.paid_sgd! * 100) - Math.round(fee * 100)) / 100)],
    [
      staffRole(row),
      processed ? (
        <ProcessedByValue
          value={processed}
          href={staffHref(row)}
          what={row.variant ?? typeOf(row)}
          onChanged={ownSale ? onProcessedBy : undefined}
        />
      ) : (
        row.instructor_name && staffHref(row) ? <NewTabLink href={staffHref(row)!}>{row.instructor_name}</NewTabLink> : row.instructor_name
      ),
    ],
    ["PayNow confirmed by", known?.paynow_confirmed_by],
    ["Changes to this amount", isPay && edited && <PayHistory row={row} />],
  ];
  return (
    <div className="space-y-3 text-sm">
      {cameBack(row) && <p className="text-muted">Back with you from this day, so it comes off your refunds.</p>}
      {row.complimentary && <p className="text-muted">Given free, and counted in no total.</p>}
      {row.kind === "fee" && <p className="text-muted">Stripe kept this on a payment that went back before the sale was finished.</p>}
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 min-[340px]:grid-cols-2 @[940px]:grid-cols-4">
        {facts.map(
          ([label, value]) =>
            value && (
              <div key={label} className="min-w-0">
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="break-words font-medium tabular-nums text-ink">{value}</dd>
              </div>
            ),
        )}
      </dl>
      {details.status === "failed" && row.method_label?.includes("PayNow") && <LoadFailure what="who confirmed the PayNow" variant="inline" onRetry={retry} />}
      {row.pay_kind === "manual" && row.editable && (
        <button type="button" onClick={onDelete} className="min-h-9 rounded font-semibold text-error hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error">
          Delete this entry
        </button>
      )}
    </div>
  );
}
