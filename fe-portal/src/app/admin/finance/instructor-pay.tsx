"use client";

/**
 * Finance's second tab: what each instructor is owed in the period, session by
 * session, with the amounts to fill in or put right.
 *
 * A save reads the figures again behind the page and never clears it: the rows
 * stay mounted, so a half-typed amount in the next one is still there, and the
 * people stay in the order they were in.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertCircle, ChevronRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Badge, EmptyState, LoadFailure } from "@/components/ui";
import type { DateRange } from "@/lib/date-range";
import { answeredElsewhere, loadError, type LoadError } from "@/lib/failed-read";
import {
  deleteManualEntry,
  fetchFinance,
  financeErrorMessage,
  financeNeedsReload,
  type FinanceResponse,
  type FinanceRow,
} from "@/lib/finance";
import { byInstructor, pastMonthNotice, plural, rowKey, signedSgd, type InstructorGroup } from "@/lib/finance-view";
import { localDay } from "@/lib/local-day";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { PayRow, payBoxId } from "./pay-row";
import { Segments } from "./segments";
import { CARD } from "./summary";

/** Rows one instructor shows at a time: a year of classes is not drawn at once. */
const ROWS_SHOWN = 50;

/**
 * Where to put the reader when another tab sends them here. `n` tells two of the
 * same apart.
 */
export type PayTarget = { n: number } & (
  | { to: "row"; key: string; instructorId: string }
  | { to: "instructor"; instructorId: string }
  | { to: "first-unset" }
);

export function InstructorPay({
  active,
  range,
  entity,
  onlyUnset,
  onOnlyUnset,
  target,
  reloadKey,
  onChanged,
}: {
  /** Whether this tab is the one shown. It stays mounted, and reads only while it is. */
  active: boolean;
  range: DateRange;
  entity: string;
  onlyUnset: boolean;
  onOnlyUnset: (on: boolean) => void;
  target: PayTarget | null;
  /** Bumped when an entry was added elsewhere on the page. */
  reloadKey: number;
  /** An amount was stored or an entry deleted, so the figures elsewhere have moved. */
  onChanged: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  // The period and Entity a reading is of: one of another is no answer to this.
  const reads = `${JSON.stringify(range)}|${entity}`;
  const [loaded, setLoaded] = useState<{ reads: string; answer: FinanceResponse } | null>(null);
  const data = loaded?.reads === reads ? loaded.answer : null;
  const [error, setError] = useState<LoadError | null>(null);
  // Set when a reading behind the page failed: the rows still show, and say so.
  const [stale, setStale] = useState(false);
  const [order, setOrder] = useState<string[]>([]);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  // Rows priced while only the unpriced are shown: they stay, to be seen and undone.
  const [justSet, setJustSet] = useState<ReadonlySet<string>>(new Set());

  // Only the newest read may land: one that began before a save would put the old amount back.
  const latest = useRef(0);
  const shown = useRef<string | null>(null);

  const load = useCallback(
    async (quiet: boolean) => {
      if (!api) return;
      const seq = ++latest.current;
      if (!quiet) {
        setLoaded(null);
        setError(null);
        setJustSet(new Set());
        shown.current = null;
      }
      setStale(false);
      try {
        const answer = await fetchFinance(api, timezone, { side: "pay", range, entity });
        if (seq !== latest.current) return;
        // A backend from before `side` answers with every row.
        const rows = answer.rows.filter((r) => r.pay_kind !== null);
        setLoaded({ reads, answer: { ...answer, rows } });
        setError(null);
        if (!quiet) {
          const groups = byInstructor(rows, answer.instructor_totals);
          setOrder(groups.map((g) => g.id));
          setOpen(new Set(groups.slice(0, 1).map((g) => g.id)));
          shown.current = reads;
        }
      } catch (err) {
        if (seq !== latest.current || answeredElsewhere(err)) return;
        if (quiet) setStale(true);
        else setError(loadError(err));
      }
    },
    [api, timezone, range, entity, reads],
  );

  // Coming back to the tab reads behind what is already there; another period or Entity starts over.
  useEffect(() => {
    if (active) void load(shown.current === reads);
  }, [active, load, reads, reloadKey]);

  // A target waits for the rows it is among.
  const [arrived, setArrived] = useState(0);
  if (active && data && target && target.n !== arrived) {
    setArrived(target.n);
    if (target.to !== "first-unset") setOpen((o) => new Set(o).add(target.instructorId));
  }
  useEffect(() => {
    if (!arrived || !target || target.n !== arrived) return;
    const box =
      target.to === "row"
        ? document.getElementById(payBoxId(target.key))
        : target.to === "first-unset"
          ? document.querySelector<HTMLElement>('[data-unset="true"] input')
          : document.getElementById(`pay-of-${target.instructorId}`);
    box?.focus({ preventScroll: true });
    box?.scrollIntoView({ block: "center" });
    // Once per arrival: `target` changes identity only with its `n`.
  }, [arrived, target]);

  function stored(row: FinanceRow, amount: number | null) {
    const key = rowKey(row);
    setJustSet((s) => new Set(s).add(key));
    const now = { pay_sgd: amount, unpriced: amount === null && row.pay_kind !== "manual" };
    setLoaded(
      (l) => l && { ...l, answer: { ...l.answer, rows: l.answer.rows.map((r) => (rowKey(r) === key ? { ...r, ...now } : r)) } },
    );
    void load(true);
    onChanged();
  }

  async function remove(row: FinanceRow) {
    if (!api || !window.confirm("Delete this entry? This cannot be undone.")) return;
    try {
      await deleteManualEntry(api, row.id);
      toast.success("Entry deleted");
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't delete"));
      if (!financeNeedsReload(err)) return;
    }
    await load(true);
    onChanged();
  }

  function gone(why: string) {
    toast.error(why);
    void load(true);
    onChanged();
  }

  if (error) {
    return (
      <div className={CARD}>
        <LoadFailure what="the instructors' pay" detail={error.detail} onRetry={() => load(false)} />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex items-center justify-center py-16 text-muted">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  const groups = byInstructor(data.rows, data.instructor_totals, order);
  const edited = new Set((data.edited_pay ?? []).map((e) => `${e.pay_kind}:${e.id}:${e.instructor_id}`));
  const isEdited = (r: FinanceRow) => edited.has(`${r.pay_kind}:${r.id}:${r.instructor_id}`);
  const rowsOf = (g: InstructorGroup) =>
    onlyUnset ? g.rows.filter((r) => r.unpriced || justSet.has(rowKey(r))) : g.rows;
  const listed = groups.filter((g) => rowsOf(g).length > 0);
  const notice = pastMonthNotice(range, localDay(timezone));

  return (
    <div className="@container space-y-4">
      {notice && data.rows.length > 0 && (
        <p className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-4 py-2.5 text-sm font-medium text-warning-ink">
          <AlertCircle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          {notice}
        </p>
      )}
      {stale && <LoadFailure what="the latest amounts" variant="inline" onRetry={() => load(true)} />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          <span className="font-semibold tabular-nums text-ink">{signedSgd(data.totals.instructor_pay_sgd)}</span> owed to{" "}
          {plural(groups.length, "instructor")}
        </p>
        <Segments
          label="Which sessions"
          value={onlyUnset ? "unset" : "all"}
          onChange={(v) => {
            setJustSet(new Set());
            onOnlyUnset(v === "unset");
          }}
          options={[
            { value: "all", label: "All sessions" },
            { value: "unset", label: `Needs an amount ${data.unpriced_count}`, disabled: data.unpriced_count === 0 && !onlyUnset },
          ]}
        />
      </div>
      {listed.length === 0 ? (
        onlyUnset && data.rows.length > 0 ? (
          <EmptyState title="Every session has an amount" description="Show all sessions to change one." />
        ) : (
          <EmptyState title="No sessions were taught in this period" description="Sessions appear here once they have ended." />
        )
      ) : (
        <div className={CARD}>
          {listed.map((g) => (
            <Instructor
              key={g.id}
              group={g}
              open={onlyUnset || open.has(g.id)}
              // While only the unpriced are listed, everyone is open: there is nothing else to see.
              onToggle={
                onlyUnset
                  ? undefined
                  : () =>
                      setOpen((o) => {
                        const next = new Set(o);
                        if (!next.delete(g.id)) next.add(g.id);
                        return next;
                      })
              }
              rows={rowsOf(g)}
              // A row sent for from another tab is drawn however far down it is.
              mustShow={target?.to === "row" ? target.key : null}
              renderRow={(r) => (
                <PayRow
                  key={rowKey(r)}
                  row={r}
                  edited={isEdited(r)}
                  onlyUnset={onlyUnset}
                  onStored={stored}
                  onGone={gone}
                  onDelete={remove}
                />
              )}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function Instructor({
  group,
  open,
  onToggle,
  rows,
  mustShow,
  renderRow,
}: {
  group: InstructorGroup;
  open: boolean;
  onToggle?: () => void;
  rows: FinanceRow[];
  mustShow: string | null;
  renderRow: (row: FinanceRow) => React.ReactNode;
}) {
  const listId = useId();
  const [shown, setShown] = useState(ROWS_SHOWN);
  // Drawn from its first opening on, and hidden after: closing somebody must not
  // drop an amount that was refused in one of their rows.
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const wanted = mustShow === null ? -1 : rows.findIndex((r) => rowKey(r) === mustShow);
  const count = Math.max(shown, wanted + 1);
  const heading = (
    <>
      <ChevronRight
        aria-hidden
        className={cn("h-4 w-4 shrink-0 text-muted transition-transform motion-reduce:transition-none", open && "rotate-90")}
      />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm font-semibold text-ink">{group.name}</span>
        <span className="block text-sm text-muted">
          {[group.sessions > 0 && plural(group.sessions, "session"), group.manual > 0 && plural(group.manual, "manual entry", "manual entries")]
            .filter(Boolean)
            .join(", ")}
        </span>
      </span>
      {group.toSet > 0 && <Badge tone="warning">{group.toSet} to set</Badge>}
      <span className="shrink-0 text-base font-semibold tabular-nums text-ink">{signedSgd(group.totalSgd)}</span>
    </>
  );
  const bar = "flex w-full items-center gap-3 px-4 py-3.5 text-left @[760px]:px-5";
  return (
    <section aria-label={group.name} className="border-t border-border first:border-t-0">
      <h2 className="font-normal tracking-normal">
        {onToggle ? (
          <button
            type="button"
            id={`pay-of-${group.id}`}
            aria-expanded={open}
            aria-controls={listId}
            onClick={onToggle}
            className={cn(bar, "hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent")}
          >
            {heading}
          </button>
        ) : (
          <span className={bar}>{heading}</span>
        )}
      </h2>
      <div id={listId} hidden={!open}>
        {opened && (
          <>
            <ul>{rows.slice(0, count).map(renderRow)}</ul>
            {rows.length > count && (
              <div className="border-t border-border/60 px-5 py-2 text-right">
                <button
                  type="button"
                  onClick={() => setShown(count + ROWS_SHOWN)}
                  className="min-h-9 rounded-md text-sm font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Show {Math.min(ROWS_SHOWN, rows.length - count)} more of {rows.length}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
