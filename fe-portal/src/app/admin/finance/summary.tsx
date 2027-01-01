"use client";

/**
 * Finance's first tab: the period as a statement, Revenue less Expenses, each
 * line of which opens the rows behind it, and the money that is not in it yet.
 *
 * It reads the period and the company and nothing else, and adds nothing up:
 * every figure arrives computed from one backend read
 * (be/src/services/finance/overview.ts), over the same rows Report lists.
 */
import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { LoadFailure } from "@/components/ui";
import { Link } from "@/components/ui/link";
import type { ReadState } from "@/lib/failed-read";
import { METHOD_CATEGORY_LABEL, SALE_CATEGORY_LABEL, type FinanceAttention, type FinanceOverview } from "@/lib/finance";
import { NEEDS_AMOUNT, type ReportFilter } from "@/lib/finance-report";
import { plural, signedSgd } from "@/lib/finance-view";
import { cn } from "@/lib/utils";
import { ticketHref } from "@/lib/workshop-places";

export const CARD = "min-w-0 rounded-xl border border-border bg-card";
const SECTION = cn(CARD, "px-4 pb-2 pt-4 md:px-6 md:pb-3 md:pt-5");
const TITLE = "text-base font-semibold text-ink";
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** What the figures leave out. Stripe's fees are in them. */
const NOT_RECORDED_COSTS = "Profit is before rent, salaries and other costs not recorded here.";

type Open = (filter: Partial<ReportFilter>) => void;

export function Summary({
  overview,
  attention,
  onRetryAttention,
  onOpen,
}: {
  overview: FinanceOverview;
  attention: ReadState<FinanceAttention>;
  onRetryAttention: () => void;
  /** Opens Report on the rows behind a line. */
  onOpen: Open;
}) {
  return (
    <div className="@container space-y-5">
      <div>
        <dl className={cn(CARD, "grid grid-cols-1 @[560px]:grid-cols-3")}>
          <Headline label="Revenue" sgd={overview.revenue_sgd} />
          <Headline label="Expenses" sgd={overview.expenses_sgd} />
          <Headline label="Profit" sgd={overview.profit_sgd} />
        </dl>
        <p className="mt-2.5 text-xs text-muted">{NOT_RECORDED_COSTS}</p>
      </div>
      <div className="grid grid-cols-1 items-start gap-5 @[760px]:grid-cols-2">
        <Revenue overview={overview} onOpen={onOpen} />
        <div className="min-w-0 space-y-5">
          <Expenses overview={overview} onOpen={onOpen} />
          <section className={SECTION} aria-label="Profit">
            <h2 className={TITLE}>Profit</h2>
            <Line label="Revenue" sgd={overview.revenue_sgd} />
            <Line label="Less expenses" sgd={0 - overview.expenses_sgd} />
            <Total label="Profit" sgd={overview.profit_sgd} />
            <p className="pb-2 text-xs text-muted">{NOT_RECORDED_COSTS}</p>
          </section>
          <NotCounted attention={attention} onRetry={onRetryAttention} />
        </div>
      </div>
    </div>
  );
}

function Headline({ label, sgd }: { label: string; sgd: number }) {
  return (
    // On a phone, one under another: three side by side would break a figure in two.
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 border-border px-4 py-2.5 not-first:border-t @[560px]:block @[560px]:px-6 @[560px]:py-5 @[560px]:not-first:border-l @[560px]:not-first:border-t-0">
      <dt className="text-sm font-medium text-muted">{label}</dt>
      <dd className="text-title font-semibold tabular-nums text-ink @[560px]:mt-0.5">{signedSgd(sgd)}</dd>
    </div>
  );
}

/* ---------------------------------- Lines ---------------------------------- */

/** One line of the statement. With `onOpen` or `href`, the way to the rows behind it. */
function Line({ label, sgd, onOpen, href, part }: { label: string; sgd: number; onOpen?: () => void; href?: string; part?: boolean }) {
  const words = (
    <>
      <span className={cn("min-w-0 break-words", (onOpen || href) && "group-hover:text-accent group-hover:underline")}>{label}</span>
      <span className={cn("shrink-0 tabular-nums", sgd < 0 && "text-error")}>{signedSgd(sgd === 0 ? 0 : sgd)}</span>
    </>
  );
  const line = cn("group flex w-full items-baseline justify-between gap-4 rounded-sm py-2.5 text-left text-sm md:py-2", part ? "pl-4 text-muted" : "text-ink", FOCUS);
  if (href) return <Link href={href} className={line}>{words}</Link>;
  return onOpen ? (
    <button type="button" onClick={onOpen} className={line}>
      {words}
    </button>
  ) : (
    <div className={line}>{words}</div>
  );
}

function Total({ label, sgd }: { label: string; sgd: number }) {
  return (
    <div className="mt-1.5 flex items-baseline justify-between gap-4 border-t border-border py-3 text-sm font-semibold text-ink">
      <span>{label}</span>
      <span className={cn("shrink-0 tabular-nums", sgd < 0 && "text-error")}>{signedSgd(sgd)}</span>
    </div>
  );
}

const Group = ({ children }: { children: string }) => <h3 className="mb-0.5 mt-4 text-xs font-medium text-muted">{children}</h3>;

function Revenue({ overview, onOpen }: { overview: FinanceOverview; onOpen: Open }) {
  const { totals, revenue_by_payment: paid } = overview;
  return (
    <section className={SECTION} aria-label="Revenue">
      <h2 className={TITLE}>Revenue</h2>
      <Group>By what was sold</Group>
      {overview.sales_by_category
        .filter((c) => c.count > 0)
        .map((c) => (
          <Line
            key={c.category}
            label={SALE_CATEGORY_LABEL[c.category]}
            sgd={c.gross_sgd}
            onOpen={() => onOpen({ show: "sales", type: `category:${c.category}` })}
          />
        ))}
      <Line label="Discounts" sgd={0 - totals.discounts_sgd} onOpen={() => onOpen({ show: "discounted" })} />
      <Line label="Refunds" sgd={0 - totals.refunds_sgd} onOpen={() => onOpen({ show: "refunds" })} />
      <Total label="Total" sgd={overview.revenue_sgd} />
      <Group>By how it was paid</Group>
      <Line label="Through Stripe" sgd={paid.stripe_sgd} onOpen={() => onOpen({ show: "customers", paid: "stripe" })} />
      <Line label="Not through Stripe" sgd={paid.not_stripe_sgd} onOpen={() => onOpen({ show: "customers", paid: "not_stripe" })} />
      {paid.not_stripe.map((m) => (
        <Line
          key={m.method ?? "none"}
          part
          label={m.method ? METHOD_CATEGORY_LABEL[m.method] : "Not recorded"}
          sgd={m.amount_sgd}
          onOpen={() => onOpen({ show: "customers", paid: m.method ? `not_stripe:${m.method}` : "not_recorded" })}
        />
      ))}
      <Total label="Total" sgd={overview.revenue_sgd} />
    </section>
  );
}

function Expenses({ overview, onOpen }: { overview: FinanceOverview; onOpen: Open }) {
  const { unpriced_count: unset, stripe_fees_missing: noFee } = overview;
  return (
    <section className={SECTION} aria-label="Expenses">
      <h2 className={TITLE}>Expenses</h2>
      <Line label="Instructor pay" sgd={overview.instructor_pay_sgd} onOpen={() => onOpen({ show: "pay" })} />
      {overview.by_instructor.map((i) => (
        <Line
          key={i.instructor_id}
          part
          label={i.instructor_name}
          sgd={i.total_sgd}
          onOpen={() => onOpen({ show: "pay", by: i.instructor_id })}
        />
      ))}
      <Line label="Stripe fees" sgd={overview.stripe_fees_sgd} onOpen={() => onOpen({ paid: "stripe" })} />
      <Total label="Total" sgd={overview.expenses_sgd} />
      {unset > 0 && (
        <NotIncluded words={`${needsAmount(unset)}, so not included.`}>
          <button type="button" onClick={() => onOpen({ show: NEEDS_AMOUNT })} className={cn("shrink-0 font-semibold underline underline-offset-2", FOCUS)}>
            Add
          </button>
        </NotIncluded>
      )}
      {noFee > 0 && <NotIncluded words={`${plural(noFee, "payment")} ${noFee === 1 ? "has" : "have"} no Stripe fee recorded, so not included.`} />}
    </section>
  );
}

export const needsAmount = (n: number) => `${plural(n, "session")} ${n === 1 ? "needs" : "need"} an amount`;

const NotIncluded = ({ words, children }: { words: string; children?: React.ReactNode }) => (
  <p className="mb-2 flex items-center justify-between gap-4 rounded-lg bg-warning/15 px-3.5 py-2.5 text-sm font-medium text-warning-ink">
    <span>{words}</span>
    {children}
  </p>
);

/* ------------------------------ Not counted yet ----------------------------- */

/** As of now and for the whole studio, whatever the period: money on its way in, and money that should go back. */
function NotCounted({ attention, onRetry }: { attention: ReadState<FinanceAttention>; onRetry: () => void }) {
  if (attention.status === "failed") {
    return (
      <div className={CARD}>
        <LoadFailure what="the payments waiting on you" onRetry={onRetry} />
      </div>
    );
  }
  if (attention.status !== "loaded") return null;
  const { paynow, part_payments: part, cancelled_workshops: held } = attention.data;
  return (
    <>
      {(paynow.count > 0 || part.count > 0) && (
        <section className={SECTION} aria-label="Not counted yet">
          <h2 className={TITLE}>Not counted yet</h2>
          {paynow.count > 0 && <Line label={`PayNow to confirm (${paynow.count})`} sgd={paynow.amount_sgd} href="/admin/paynow" />}
          {part.count > 0 && <Line label={`Partial payments held (${part.count})`} sgd={part.held_sgd} href="/admin/purchases" />}
        </section>
      )}
      {held.count > 0 && <CancelledWorkshops held={held} />}
    </>
  );
}

/** A cancelled workshop's tickets are refunded one customer at a time, on each one's own page. */
function CancelledWorkshops({ held }: { held: FinanceAttention["cancelled_workshops"] }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <section className={SECTION} aria-label="Cancelled workshops to refund">
      <h2 className={TITLE}>Cancelled workshops to refund</h2>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className={cn("group flex w-full items-baseline justify-between gap-4 rounded-sm py-2.5 text-left text-sm text-ink md:py-2", FOCUS)}
      >
        <span className="min-w-0 break-words group-hover:text-accent group-hover:underline">
          {plural(held.count, "workshop")}, {plural(held.customer_count, "customer")} not refunded
          <ChevronDown aria-hidden className={cn("ml-1 inline h-4 w-4 text-muted transition-transform motion-reduce:transition-none", open && "rotate-180")} />
        </span>
        <span className="shrink-0 tabular-nums">{signedSgd(held.amount_sgd)}</span>
      </button>
      <div id={listId} hidden={!open} className="pb-2">
        {held.workshops.map((w) => (
          <div key={w.workshop_id}>
            <h3 className="mt-2 break-words text-xs font-medium text-muted">{w.workshop_name}</h3>
            {w.places.map((p) => (
              <Line
                key={p.purchase_id ?? p.booking_id}
                label={p.by_hand ? `${p.client_name}, give back by hand` : p.client_name}
                sgd={p.amount_sgd}
                href={ticketHref(p)}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
