"use client";

/**
 * The Finance overview — the period's figures, above the ledger's filters.
 *
 * It reads a PERIOD and nothing else. The filters below it narrow the table,
 * never these numbers: a reader who has scrolled past a filter row has no way
 * to know a headline figure moved because of it, so the figures don't move.
 *
 * Nothing here adds anything up. Every number arrives computed from one backend
 * read (be/src/services/finance/overview.ts), which regroups the same rows the
 * table shows — so a category breakdown can't disagree with the Gross figure
 * sitting above it.
 */

import { useState } from "react";
import { AlertCircle, ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import { formatSgd } from "@/lib/formatters";
import {
  NO_ENTITY_LABEL,
  SALE_CATEGORY_LABEL,
  type ClassPopularity,
  type FinanceOverview,
  type SaleCategory,
} from "@/lib/finance";

/**
 * One colour per sale category, kept here rather than in the theme because
 * nothing outside this file speaks in categories. Neighbours in this order stay
 * apart for colour-blind readers and each is 3:1 on a card, so change one only
 * by checking it against the colours either side of it.
 *
 * Colour never carries a value alone — every category has its label and its
 * figure beside its swatch.
 */
const CATEGORY_COLOR: Record<SaleCategory, string> = {
  classes: "#3f51c7",
  pt: "#0f9fb5",
  workshops: "#cc7a12",
  corporate: "#8a5cc4",
  merch: "#4b9a5f",
};

/**
 * One grid for the whole overview, so every card edge lines up with the one
 * above it. It answers to its own width and not the window's: the sidebar
 * collapses, which moves the page's width without the window changing size.
 */
export function OverviewPanel({
  data,
  unpricedCount,
  entityName,
}: {
  data: FinanceOverview;
  /** Sessions with no pay set — Net excludes them, so Net must say so. */
  unpricedCount: number;
  /** The Entity the figures are narrowed to ("No entity" included); null/absent for the whole studio. */
  entityName?: string | null;
}) {
  return (
    <div className="@container">
      <div className="grid gap-4 @[680px]:grid-cols-2 @[1000px]:grid-cols-3">
        <MoneyChain data={data} unpricedCount={unpricedCount} />
        <MembersPanel data={data} entityName={entityName} />
        <SalesByCategory data={data} />
        <ByInstructor data={data} />
        <ClassPopularityPanel rows={data.classes} />
      </div>
    </div>
  );
}

/* ---------------------------------- Card ----------------------------------- */

const CARD = "min-w-0 rounded-xl border border-border bg-card p-5 shadow-soft";

function Panel({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`flex flex-col ${CARD}`}>
      <h2 className="text-base font-semibold text-ink">{title}</h2>
      {subtitle && <p className="mt-1 text-xs text-muted">{subtitle}</p>}
      <div className="mt-5 flex flex-1 flex-col">{children}</div>
    </section>
  );
}

/** An empty panel fills its box, not one grey line stranded at the top of it. */
function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex min-h-24 flex-1 items-center justify-center rounded-lg bg-paper px-4 text-center text-xs text-muted">
      {children}
    </p>
  );
}

/* ------------------------------- Money chain ------------------------------- */

/**
 * Net, then the sum it is made of: gross, less each deduction. Net leads
 * because it is the answer; the four figures under it are the working.
 *
 * Each deduction carries its minus sign in the figure itself, so the sum still
 * reads on a narrow screen, where the figures stack two by two.
 */
function MoneyChain({
  data,
  unpricedCount,
}: {
  data: FinanceOverview;
  unpricedCount: number;
}) {
  const { totals } = data;
  const terms = [
    { label: "Gross sales", value: formatSgd(totals.gross_sgd) },
    { label: "Discounts", value: deduction(totals.discounts_sgd) },
    { label: "Refunds", value: deduction(totals.refunds_sgd) },
    { label: "Instructor pay", value: deduction(totals.instructor_pay_sgd) },
  ];
  return (
    <section className={`@container flex flex-col @[680px]:col-span-2 ${CARD}`}>
      <h2 className="text-base font-semibold text-ink">Net</h2>
      <p className="mt-2 break-words text-4xl font-bold tracking-tight text-ink">
        {formatSgd(totals.net_sgd)}
      </p>
      {unpricedCount > 0 && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-warning-ink">
          <AlertCircle aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" />
          Excludes {unpricedCount} unpriced {unpricedCount === 1 ? "session" : "sessions"}
        </p>
      )}
      <dl className="mt-auto grid grid-cols-2 gap-x-6 gap-y-4 pt-6 @[560px]:grid-cols-4">
        {terms.map((t) => (
          <div key={t.label} className="min-w-0 border-t border-border pt-3">
            <dt className="text-xs text-muted">{t.label}</dt>
            <dd className="mt-1 break-words text-lg font-semibold text-ink">{t.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * A zero deduction stays plain — "−$0" reads like a debt that isn't one. Pay is
 * below zero when a period's deductions outweigh its pay, which adds to Net.
 */
function deduction(amount: number): string {
  if (amount === 0) return formatSgd(0);
  return `${amount > 0 ? "−" : "+"}${formatSgd(Math.abs(amount))}`;
}

/* --------------------------------- Members --------------------------------- */

function MembersPanel({ data, entityName }: { data: FinanceOverview; entityName?: string | null }) {
  const { members, held_on_open_purchases_sgd: held } = data;
  return (
    <Panel title="Members">
      <dl className="divide-y divide-border">
        {/* Dated out loud because it is the one count here that does not move
            with the period — it is a stock read today, not a flow measured over
            the window. A reader scanning period figures will otherwise take it
            for one. */}
        <Stat
          label="Active today"
          value={String(members.active)}
          hint={
            entityName
              ? `Holding a live ${entityName === NO_ENTITY_LABEL ? "package with no entity" : `${entityName} package`}, whatever the period`
              : "Holding a live package, whatever the period"
          }
        />
        <Stat
          label="Joined"
          value={String(members.joined)}
          hint={entityName ? "New in the period, whole studio" : "New in the period"}
        />
        {/* Money the studio is holding against nothing granted. It is
            deliberately outside the money chain: it is not revenue and must not
            move Gross or Net, but it is cash in the account and leaving it off
            the page entirely would be its own kind of lie. */}
        {held > 0 && (
          <Stat
            label="Held on partial payments"
            value={formatSgd(held)}
            hint={`Not revenue, not in Net. Held today, whatever the period${entityName ? ", whole studio" : ""}`}
          />
        )}
      </dl>
    </Panel>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <dt className="min-w-0">
        <span className="block text-sm font-medium text-ink">{label}</span>
        <span className="mt-0.5 block text-xs text-muted">{hint}</span>
      </dt>
      <dd className="shrink-0 text-lg font-semibold text-ink">{value}</dd>
    </div>
  );
}

/* ---------------------------- Sales by category ---------------------------- */

/**
 * One bar split into its parts, over the list that names them. The categories
 * sum to Gross exactly, which is the one condition under which a part-to-whole
 * bar is honest; the amounts are what an owner writes down, so the list carries
 * those and the bar carries only the shape.
 */
function SalesByCategory({ data }: { data: FinanceOverview }) {
  const rows = data.sales_by_category;
  // The Gross figure itself: the categories sum to it by construction
  // (services/finance/overview.ts), and re-adding them here in floating point
  // drifts — S$580.00000000001 beside a figure reading S$580.
  const total = data.totals.gross_sgd;

  return (
    <Panel title="What sold" subtitle="Gross sales by category">
      {total === 0 ? (
        <Empty>Nothing sold in this period.</Empty>
      ) : (
        <>
          <div aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full">
            {rows
              .filter((r) => r.gross_sgd > 0)
              .map((r) => (
                <span
                  key={r.category}
                  title={`${SALE_CATEGORY_LABEL[r.category]}: ${formatSgd(r.gross_sgd)}`}
                  className="min-w-0.5 basis-0"
                  style={{ flexGrow: r.gross_sgd, backgroundColor: CATEGORY_COLOR[r.category] }}
                />
              ))}
          </div>
          <ul className="mt-5 space-y-3.5">
            {rows.map((r) => {
              const sold = r.gross_sgd > 0;
              return (
                <li key={r.category} className="flex items-start gap-2.5 text-sm">
                  <span
                    aria-hidden
                    className="mt-1 h-2.5 w-2.5 shrink-0 rounded-sm bg-warm"
                    style={sold ? { backgroundColor: CATEGORY_COLOR[r.category] } : undefined}
                  />
                  <span className={`min-w-0 flex-1 ${sold ? "text-ink" : "text-muted"}`}>
                    {SALE_CATEGORY_LABEL[r.category]}
                    {r.count > 0 && (
                      <span className="mt-0.5 block text-xs text-muted">
                        {r.count} {r.count === 1 ? "transaction" : "transactions"}
                        {/* Only where it says something: "collected" equal to
                            gross on every row hides the rows where it isn't. */}
                        {r.collected_sgd !== r.gross_sgd &&
                          `, ${formatSgd(r.collected_sgd)} collected`}
                      </span>
                    )}
                  </span>
                  {sold && (
                    <span className="shrink-0 tabular-nums text-muted">
                      {Math.round((r.gross_sgd / total) * 100)}%
                    </span>
                  )}
                  <span
                    className={`min-w-22 shrink-0 text-right tabular-nums ${
                      sold ? "font-semibold text-ink" : "text-muted"
                    }`}
                  >
                    {formatSgd(r.gross_sgd)}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Panel>
  );
}

/* ------------------------------ Ranked lists ------------------------------- */

/** Rows a ranked list shows before it is asked for the rest. */
const RANKED_ROWS = 6;

interface RankedRow {
  key: string;
  name: string;
  detail?: React.ReactNode;
  /** What the bar measures. Below zero (deductions outweighing pay) draws none. */
  amount: number;
  value: string;
}

/**
 * Name and figure on one line, the bar on its own beneath: nobody has to trace
 * a row across the card to match the two.
 *
 * Capped, because one long list would stretch every card beside it.
 */
function RankedList({ rows, noun }: { rows: RankedRow[]; noun: string }) {
  const [all, setAll] = useState(false);
  const max = Math.max(...rows.map((r) => r.amount), 0);
  const shown = all ? rows : rows.slice(0, RANKED_ROWS);
  return (
    <>
      <ul className="space-y-4">
        {shown.map((r) => (
          <li key={r.key}>
            <div className="flex items-baseline gap-3 text-sm">
              <span className="min-w-0 flex-1 truncate text-ink" title={r.name}>
                {r.name}
              </span>
              {r.detail && <span className="shrink-0 text-xs text-muted">{r.detail}</span>}
              <span className="min-w-8 shrink-0 text-right font-semibold tabular-nums text-ink">
                {r.value}
              </span>
            </div>
            <div aria-hidden className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-warm">
              <div
                className="h-full rounded-full bg-accent"
                style={{ width: max > 0 ? `${(Math.max(r.amount, 0) / max) * 100}%` : "0%" }}
              />
            </div>
          </li>
        ))}
      </ul>
      {rows.length > RANKED_ROWS && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll((v) => !v)}
          className="-mb-2 mt-3 min-h-9 self-start text-xs font-semibold text-accent hover:underline"
        >
          {all ? "Show fewer" : `Show all ${rows.length} ${noun}`}
        </button>
      )}
    </>
  );
}

function ByInstructor({ data }: { data: FinanceOverview }) {
  const rows = data.by_instructor;
  return (
    <Panel title="By instructor" subtitle="Pay owed for the period, and sessions with pay set">
      {rows.length === 0 ? (
        <Empty>No priced sessions in this period.</Empty>
      ) : (
        <RankedList
          noun="instructors"
          rows={rows.map((t) => ({
            key: t.instructor_id,
            name: t.instructor_name,
            detail: `${t.session_count} ${t.session_count === 1 ? "session" : "sessions"}`,
            amount: t.total_sgd,
            value: formatSgd(t.total_sgd),
          }))}
        />
      )}
    </Panel>
  );
}

/* ---------------------------- Class popularity ----------------------------- */

function ClassPopularityPanel({ rows }: { rows: ClassPopularity[] }) {
  // All time has nothing before it to compare with.
  const compared = rows.some((r) => r.previous != null);
  return (
    <Panel
      title="Class popularity"
      subtitle={compared ? "Check-ins, and the change from the period before" : "Check-ins, not bookings"}
    >
      {rows.length === 0 ? (
        <Empty>No classes were attended in this period.</Empty>
      ) : (
        <RankedList
          noun="classes"
          rows={rows.map((r) => ({
            key: r.class_type_id,
            name: r.name,
            detail: r.previous == null ? undefined : <Trend now={r.attended} before={r.previous} />,
            amount: r.attended,
            value: String(r.attended),
          }))}
        />
      )}
    </Panel>
  );
}

function Trend({ now, before }: { now: number; before: number }) {
  const delta = now - before;
  const Icon = delta > 0 ? ArrowUpRight : delta < 0 ? ArrowDownRight : Minus;
  const tone = delta > 0 ? "text-sage" : delta < 0 ? "text-error" : "text-muted";
  return (
    <span
      className={`inline-flex items-center gap-0.5 tabular-nums ${tone}`}
      title={`${before} in the previous period of the same length`}
    >
      <Icon aria-hidden className="h-3 w-3" />
      {delta === 0 ? "level" : `${delta > 0 ? "+" : "−"}${Math.abs(delta)}`}
    </span>
  );
}
