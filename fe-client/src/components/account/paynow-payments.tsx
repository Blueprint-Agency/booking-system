"use client";

/**
 * PayNow payments on the member's account: one they have not finished, one the
 * studio is still checking, or one it could not find. Above the packages, like
 * a partial payment, because nothing has been added to the account for it yet.
 * One the studio has not decided can be cancelled from here.
 */
import { useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { CancelPaynowSheet } from "@/components/checkout/cancel-paynow-sheet";
import { Pager } from "@/components/ui/pager";
import { BTN_CANCEL } from "@/components/ui/styles";
import { useHoldLoader } from "@/lib/loading-store";
import { paynowHref } from "@/lib/online-payments-rule";
import {
  CANCEL_REFUSED,
  canCancelPaynow,
  paynowNoun,
  usePaynowPayments,
  type PaynowPayment,
  type PaynowStatus,
} from "@/lib/paynow";
import { formatDayAndTime } from "@/lib/studio-time";
import { cn, formatSgd } from "@/lib/utils";

/** Few enough that what the page is for stays in view below them. */
const PAGE_SIZE = 3;

const STATES: Partial<Record<PaynowStatus, { label: string; tone: string; text: string }>> = {
  awaiting: {
    label: "Not paid yet",
    tone: "bg-ink/5 text-muted",
    text: "Pay the studio's QR, then tell them you've paid.",
  },
  submitted: {
    label: "Pending confirmation",
    tone: "bg-warning/15 text-ink",
    text: "The studio is checking your payment. This is added to your account once they confirm it.",
  },
  rejected: {
    label: "Payment not found",
    tone: "bg-error/10 text-error",
    text: "The studio couldn't find this payment. Nothing was added to your account.",
  },
};

export function PaynowPayments() {
  const { payments, loading, failed, refetch, drop } = usePaynowPayments();
  const [wantedPage, setWantedPage] = useState(1);
  const [cancelling, setCancelling] = useState<PaynowPayment | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // It sits at the top: the page waits for it rather than be pushed down when it lands.
  useHoldLoader(loading);
  if (failed) {
    return (
      <div className="mt-6 flex items-start gap-2 rounded-2xl border border-ink/10 bg-warm px-4 py-3 text-sm text-ink">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
        <span>We couldn&apos;t load your PayNow payments just now. Refresh the page. Nothing has been lost.</span>
      </div>
    );
  }
  if (payments.length === 0) return null;

  const pages = Math.ceil(payments.length / PAGE_SIZE);
  // Cancelling the only one on the last page leaves that page behind.
  const page = Math.min(wantedPage, pages);
  return (
    <div className="mt-6">
      <h3 ref={headingRef} tabIndex={-1} className="mb-3 text-base font-bold text-ink outline-none">
        PayNow payments
      </h3>
      <ul className="space-y-3">
        {payments.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((p) => (
          <PaynowCard key={p.id} payment={p} onCancel={() => setCancelling(p)} />
        ))}
      </ul>
      <Pager label="PayNow payment pages" page={page} pages={pages} onChange={setWantedPage} />
      {cancelling && (
        <CancelPaynowSheet
          payment={cancelling}
          onCancelled={() => {
            setCancelling(null);
            drop(cancelling.id);
            // The button that opened the sheet goes with its card, so focus has nowhere to return to.
            headingRef.current?.focus();
            toast.success(`Your PayNow ${paynowNoun(cancelling)} was cancelled.`);
          }}
          onStale={() => {
            setCancelling(null);
            toast.warning(CANCEL_REFUSED);
            void refetch();
          }}
          onClose={() => setCancelling(null)}
        />
      )}
    </div>
  );
}

function PaynowCard({ payment, onCancel }: { payment: PaynowPayment; onCancel: () => void }) {
  const tz = useStudioZone();
  const state = STATES[payment.status];
  if (!state) return null;
  return (
    <li className="relative flex items-center gap-3 rounded-2xl border border-ink/10 bg-card p-4 shadow-soft transition-colors hover:border-ink/30 sm:p-5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* The whole card opens the payment; Cancel sits above that. */}
          <Link
            href={paynowHref(payment.id)}
            className="break-words font-medium text-ink after:absolute after:inset-0 after:rounded-2xl"
          >
            {payment.item_name}
          </Link>
          <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", state.tone)}>{state.label}</span>
        </div>
        <p className="mt-1 text-xs text-muted">{state.text}</p>
        {/* Two of the same package are told apart by when. */}
        <p className="mt-1 text-xs text-muted">
          {payment.submitted_at
            ? `Sent ${formatDayAndTime(tz, payment.submitted_at)}`
            : `Started ${formatDayAndTime(tz, payment.created_at)}`}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-2 sm:flex-row sm:items-center sm:gap-4">
        <span className="font-bold tabular-nums text-ink">{formatSgd(payment.amount_sgd)}</span>
        {canCancelPaynow(payment) && (
          <button
            type="button"
            onClick={onCancel}
            aria-label={`Cancel ${paynowNoun(payment)}: ${payment.item_name}, ${formatSgd(payment.amount_sgd)}`}
            className={cn(BTN_CANCEL, "relative z-10 min-h-[44px]")}
          >
            Cancel
          </button>
        )}
      </div>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
    </li>
  );
}
