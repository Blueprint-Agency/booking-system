"use client";

/**
 * PayNow payments on the member's account: one they have not finished, one the
 * studio is still checking, or one it could not find. Above the packages, like
 * a partial payment, because nothing has been added to the account for it yet.
 */
import Link from "next/link";
import { AlertCircle, ChevronRight } from "lucide-react";
import { useHoldLoader } from "@/lib/loading-store";
import { paynowHref } from "@/lib/online-payments-rule";
import { usePaynowPayments, type PaynowPayment, type PaynowStatus } from "@/lib/paynow";
import { cn, formatSgd } from "@/lib/utils";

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
  const { payments, loading, failed } = usePaynowPayments();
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
  return (
    <div className="mt-6">
      <h3 className="mb-3 text-base font-bold text-ink">PayNow payments</h3>
      <div className="space-y-3">
        {payments.map((p) => (
          <PaynowCard key={p.id} payment={p} />
        ))}
      </div>
    </div>
  );
}

function PaynowCard({ payment }: { payment: PaynowPayment }) {
  const state = STATES[payment.status];
  if (!state) return null;
  return (
    <Link
      href={paynowHref(payment.id)}
      className="flex items-center gap-3 rounded-2xl border border-ink/10 bg-card p-4 shadow-soft transition-colors hover:border-ink/30 sm:p-5"
    >
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-words font-medium text-ink">{payment.item_name}</span>
          <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", state.tone)}>{state.label}</span>
        </span>
        <span className="mt-1 block text-xs text-muted">{state.text}</span>
      </span>
      <span className="shrink-0 font-bold tabular-nums text-ink">{formatSgd(payment.amount_sgd)}</span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
    </Link>
  );
}
