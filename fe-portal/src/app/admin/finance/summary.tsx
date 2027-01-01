"use client";

/**
 * Finance's first tab: what the period earned, as a statement each line of which
 * opens on the rows behind it; what is waiting on an admin; and what sold.
 *
 * It reads the period and the Entity and nothing else, and adds nothing up:
 * every figure arrives computed from one backend read
 * (be/src/services/finance/overview.ts), over the same rows the other tabs list.
 */
import { useId, useState } from "react";
import Link from "next/link";
import { ArrowDownRight, ArrowUpRight, ChevronDown, ChevronRight, Minus } from "lucide-react";
import { LoadFailure } from "@/components/ui";
import type { ReadState } from "@/lib/failed-read";
import {
  SALE_CATEGORY_LABEL,
  type ClassPopularity,
  type FinanceAttention,
  type FinanceOverview,
  type LedgerSide,
} from "@/lib/finance";
import { plural, refundsLine, signedSgd } from "@/lib/finance-view";
import { formatSgd } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { ticketHref } from "@/lib/workshop-places";

export const CARD = "min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-soft";
const TITLE = "text-base font-semibold text-ink";
const ACTION =
  "inline-flex min-h-9 pointer-coarse:min-h-tap shrink-0 items-center gap-1 rounded-md text-sm font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

export function Summary({
  overview,
  attention,
  onRetryAttention,
  entityName,
  onOpenSide,
  onSetPay,
}: {
  overview: FinanceOverview;
  attention: ReadState<FinanceAttention>;
  onRetryAttention: () => void;
  /** The Entity the figures are narrowed to ("No entity" included); null for the whole studio. */
  entityName: string | null;
  /** Opens the rows behind a line of the statement. */
  onOpenSide: (side: LedgerSide) => void;
  /** Opens Instructor pay on the sessions with no amount. */
  onSetPay: () => void;
}) {
  return (
    <div className="@container space-y-5">
      <div className="grid grid-cols-1 items-start gap-5 @[760px]:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <Statement overview={overview} onOpenSide={onOpenSide} />
        <div className="space-y-5">
          <NeedsAttention
            unpriced={overview.unpriced_count}
            attention={attention}
            onRetry={onRetryAttention}
            onSetPay={onSetPay}
          />
          <WhatSold overview={overview} />
        </div>
      </div>
      <StudioActivity overview={overview} entityName={entityName} />
    </div>
  );
}

/* -------------------------------- Statement -------------------------------- */

function Statement({ overview, onOpenSide }: { overview: FinanceOverview; onOpenSide: (side: LedgerSide) => void }) {
  const { totals, unpriced_count: unpriced, sales_count: sales } = overview;
  // Each deduction as it moves Net. Pay is below zero when a period's deductions
  // outweigh it, and Refunds when more came back than went: both add to Net.
  const lines: { side: LedgerSide; label: string; hint?: string; amount: number }[] = [
    {
      side: "sales",
      label: "Sales at list price",
      hint: sales === undefined ? "Before discounts" : plural(sales, "sale"),
      amount: totals.gross_sgd,
    },
    { side: "discounted", label: "Discounts", amount: -totals.discounts_sgd },
    { side: "refunds", label: "Refunds", ...refundsLine(totals.refunds_sgd) },
    { side: "pay", label: "Instructor pay", amount: -totals.instructor_pay_sgd },
  ];
  return (
    <section className={CARD} aria-label="Net">
      <div className="p-5">
        <h2 className={TITLE}>Net</h2>
        <p className="mt-1 break-words text-title font-semibold tabular-nums text-ink">{signedSgd(totals.net_sgd)}</p>
        <p className={cn("mt-1 text-sm", unpriced > 0 ? "text-warning-ink" : "text-muted")}>
          {unpriced > 0
            ? `Not final: ${plural(unpriced, "session")} still ${unpriced === 1 ? "needs" : "need"} a pay amount`
            : "Every session has a pay amount"}
        </p>
      </div>
      <ul>
        {lines.map((l) => (
          <li key={l.side} className="border-t border-border">
            <button
              type="button"
              onClick={() => onOpenSide(l.side)}
              className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-ink">{l.label}</span>
                {l.hint && <span className="block text-sm text-muted">{l.hint}</span>}
              </span>
              <span className="shrink-0 text-base font-semibold tabular-nums text-ink">
                {/* A deduction of nothing is not a debt of nothing. */}
                {signedSgd(l.amount === 0 ? 0 : l.amount)}
              </span>
              <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------------------------- Needs your attention -------------------------- */

function NeedsAttention({
  unpriced,
  attention,
  onRetry,
  onSetPay,
}: {
  unpriced: number;
  attention: ReadState<FinanceAttention>;
  onRetry: () => void;
  onSetPay: () => void;
}) {
  const found = attention.status === "loaded" ? attention.data : null;
  const items: React.ReactNode[] = [];
  if (unpriced > 0) {
    items.push(
      <Todo
        key="pay"
        title={`${plural(unpriced, "session")} ${unpriced === 1 ? "has" : "have"} no pay amount`}
        detail="Left out of Net until you set one"
        action={
          <button type="button" onClick={onSetPay} className={ACTION}>
            Set pay
          </button>
        }
      />,
    );
  }
  if (found && found.paynow.count > 0) {
    items.push(
      <Todo
        key="paynow"
        title={`${plural(found.paynow.count, "PayNow payment")} to confirm`}
        detail={`${formatSgd(found.paynow.amount_sgd)} customers say they have sent`}
        action={<Review href="/admin/paynow" what="PayNow payments" />}
      />,
    );
  }
  if (found && found.cancelled_workshops.count > 0) items.push(<CancelledWorkshops key="workshops" held={found.cancelled_workshops} />);
  if (found && found.part_payments.count > 0) {
    items.push(
      <Todo
        key="part"
        title={`${formatSgd(found.part_payments.held_sgd)} held on ${plural(found.part_payments.count, "part payment")}`}
        detail="Not in Net until the rest is paid"
        action={<Review href="/admin/purchases" what="partial payments" />}
      />,
    );
  }
  if (items.length === 0 && attention.status !== "failed") return null;
  return (
    <section className={CARD}>
      <h2 className={cn(TITLE, "p-5 pb-3.5")}>Needs your attention</h2>
      <ul>{items}</ul>
      {attention.status === "failed" && (
        <LoadFailure what="the payments waiting on you" onRetry={onRetry} className="border-t border-border py-4" />
      )}
    </section>
  );
}

function Todo({ title, detail, action, children }: { title: string; detail: string; action: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="border-t border-border px-5 py-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-ink">{title}</p>
          <p className="text-sm text-muted">{detail}</p>
        </div>
        {action}
      </div>
      {children}
    </li>
  );
}

const Review = ({ href, what }: { href: string; what: string }) => (
  <Link href={href} aria-label={`Review ${what}`} className={ACTION}>
    Review
  </Link>
);

/** A cancelled workshop's tickets are refunded one member at a time, on each one's own page. */
function CancelledWorkshops({ held }: { held: FinanceAttention["cancelled_workshops"] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const places = held.workshops.flatMap((w) => w.places);
  const byHand = places.every((p) => p.by_hand) ? ", to give back by hand" : "";
  return (
    <Todo
      title={`${plural(held.count, "cancelled workshop")} still ${held.count === 1 ? "holds" : "hold"} ticket money`}
      detail={`${formatSgd(held.amount_sgd)} from ${plural(held.customer_count, "customer")}, not refunded${byHand}`}
      action={
        places.length === 1 ? (
          <Review href={ticketHref(places[0]!)} what={`the ticket ${places[0]!.client_name} paid for`} />
        ) : (
          <button type="button" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)} className={ACTION}>
            {open ? "Hide" : "Review"}
            <ChevronDown aria-hidden className={cn("h-3.5 w-3.5 transition-transform motion-reduce:transition-none", open && "rotate-180")} />
          </button>
        )
      }
    >
      <div id={listId} hidden={!open} className="mt-2 space-y-3 rounded-lg bg-paper px-4 py-3">
        {held.workshops.map((w) => (
          <div key={w.workshop_id}>
            <p className="break-words text-sm font-medium text-ink">{w.workshop_name}</p>
            <ul>
              {w.places.map((p) => (
                <li key={p.purchase_id ?? p.booking_id} className="flex items-center justify-between gap-3 text-sm">
                  <Link href={ticketHref(p)} className={cn(ACTION, "min-w-0 shrink break-words")}>
                    {p.client_name}
                  </Link>
                  <span className="shrink-0 tabular-nums text-muted">
                    {formatSgd(p.amount_sgd)}
                    {p.by_hand && " · give back by hand"}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Todo>
  );
}

/* --------------------------------- What sold -------------------------------- */

function WhatSold({ overview }: { overview: FinanceOverview }) {
  const sold = overview.sales_by_category.filter((c) => c.count > 0).sort((a, b) => b.collected_sgd - a.collected_sgd);
  return (
    <section className={cn(CARD, "p-5")}>
      <h2 className={TITLE}>What sold</h2>
      <p className="mb-4 text-sm text-muted">After discounts, before refunds</p>
      {sold.length === 0 ? (
        <p className="text-sm text-muted">Nothing sold in this period.</p>
      ) : (
        <Bars
          rows={sold.map((c) => ({
            key: c.category,
            name: SALE_CATEGORY_LABEL[c.category],
            detail: `${plural(c.count, "sale")}${c.gross_sgd === c.collected_sgd ? "" : `, ${formatSgd(c.gross_sgd)} at list price`}`,
            amount: c.collected_sgd,
            value: formatSgd(c.collected_sgd),
          }))}
        />
      )}
    </section>
  );
}

/** Name and figure on one line with the bar beneath, so nobody has to trace across the card to match them. */
function Bars({ rows }: { rows: { key: string; name: string; detail?: React.ReactNode; amount: number; value: string }[] }) {
  const most = Math.max(...rows.map((r) => r.amount), 0);
  return (
    <ul className="space-y-3.5">
      {rows.map((r) => (
        <li key={r.key}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 break-words text-ink">
              {r.name} {r.detail && <span className="text-muted">{r.detail}</span>}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-ink">{r.value}</span>
          </div>
          <div aria-hidden className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-warm">
            <div
              className="h-full rounded-full bg-accent"
              style={{ width: most > 0 ? `${(Math.max(r.amount, 0) / most) * 100}%` : "0%" }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

/* ------------------------------ Studio activity ----------------------------- */

/** Classes the list shows before it is asked for the rest. */
const MOST_CLASSES = 6;

/** People, not money: kept on the page, out of the way of the figures. */
function StudioActivity({ overview, entityName }: { overview: FinanceOverview; entityName: string | null }) {
  const [all, setAll] = useState(false);
  const { members, classes } = overview;
  return (
    <section aria-label="Studio activity" className="border-t border-border pt-5">
      <h2 className="text-sm font-semibold text-muted">Studio activity</h2>
      <div className="mt-3 grid grid-cols-1 items-start gap-x-10 gap-y-5 @[760px]:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <dl className="space-y-2 text-sm">
          {/* The one count here that does not move with the period, so it says when it is read. */}
          <Fact label="Members with a live package today" hint={entityName} value={members.active} />
          <Fact label="Members who joined in the period" hint={entityName ? "Whole studio" : null} value={members.joined} />
        </dl>
        <div>
          <h3 className="text-sm font-medium text-ink">Attendance by class</h3>
          {classes.length === 0 ? (
            <p className="mt-2 text-sm text-muted">No classes were attended in this period.</p>
          ) : (
            <ul className="mt-2 grid grid-cols-1 gap-x-10 gap-y-1.5 @[560px]:grid-cols-2">
              {(all ? classes : classes.slice(0, MOST_CLASSES)).map((c) => (
                <li key={c.class_type_id} className="flex flex-wrap items-baseline gap-x-3 text-sm">
                  <span className="min-w-0 flex-1 basis-24 break-words text-ink">{c.name}</span>
                  {c.previous !== null && <Trend row={{ ...c, previous: c.previous }} />}
                  <span className="min-w-8 shrink-0 text-right tabular-nums text-ink">{c.attended}</span>
                </li>
              ))}
            </ul>
          )}
          {classes.length > MOST_CLASSES && (
            <button type="button" aria-expanded={all} onClick={() => setAll((v) => !v)} className={cn(ACTION, "mt-1")}>
              {all ? "Show fewer" : `Show all ${classes.length} classes`}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function Fact({ label, hint, value }: { label: string; hint: string | null; value: number }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="min-w-0 text-ink">
        {label}
        {hint && <span className="text-muted"> ({hint})</span>}
      </dt>
      <dd className="shrink-0 tabular-nums text-ink">{value.toLocaleString()}</dd>
    </div>
  );
}

function Trend({ row }: { row: ClassPopularity & { previous: number } }) {
  const delta = row.attended - row.previous;
  const Icon = delta > 0 ? ArrowUpRight : delta < 0 ? ArrowDownRight : Minus;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 text-xs tabular-nums",
        delta > 0 ? "text-sage" : delta < 0 ? "text-error" : "text-muted",
      )}
      title={`${row.previous} in the previous period of the same length`}
    >
      <Icon aria-hidden className="h-3 w-3" />
      {delta === 0 ? "level" : `${delta > 0 ? "+" : "−"}${Math.abs(delta)}`}
      {/* The tooltip's figure, where nothing hovers. */}
      {delta !== 0 && <span className="hidden text-muted pointer-coarse:inline">from {row.previous}</span>}
    </span>
  );
}
