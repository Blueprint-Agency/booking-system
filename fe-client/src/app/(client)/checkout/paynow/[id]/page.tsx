"use client";

/**
 * One PayNow checkout: pay the studio's QR, say so, message the studio, and
 * wait for its staff to confirm, or cancel it. The backend says which of those
 * this payment is at; this page only draws it.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { CheckCircle2, CircleAlert, Clock, Loader2, MessageCircle, QrCode } from "lucide-react";
import { toast } from "sonner";
import { CancelPaynowSheet } from "@/components/checkout/cancel-paynow-sheet";
import { CheckoutFrame, checkoutCardClass } from "@/components/checkout/checkout-frame";
import { ContentLoading } from "@/components/ui/content-loading";
import { EmptyState } from "@/components/ui/empty-state";
import { BTN_CANCEL, BTN_PRIMARY, BTN_SECONDARY, NOTE } from "@/components/ui/styles";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ApiError, useApi } from "@/lib/api";
import { checkoutErrorMessage, type CheckoutErrorBody } from "@/lib/checkout-messages";
import { useMemberSession } from "@/lib/member-auth";
import {
  CANCEL_REFUSED,
  canCancelPaynow,
  paynowNoun,
  wasReplaced,
  type PaynowPaymentPage,
} from "@/lib/paynow";
import { reportError } from "@/lib/report-error";
import { cn, formatSgd } from "@/lib/utils";
import { whatsappHref } from "@/lib/whatsapp";

/** How often a page waiting on staff asks whether they have confirmed. */
const POLL_MS = 20_000;

export default function PaynowPaymentPageRoute() {
  const { id } = useParams<{ id: string }>();
  const { isLoaded, isSignedIn } = useMemberSession();
  const api = useApi();
  const router = useRouter();
  const tz = useStudioZone();
  const [payment, setPayment] = useState<PaynowPaymentPage | null>(null);
  const [failure, setFailure] = useState<"missing" | "error" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [askingCancel, setAskingCancel] = useState(false);

  const load = useCallback(
    async (quiet = false) => {
      try {
        setPayment(await api.get<PaynowPaymentPage>(`/me/paynow/${id}`));
        setFailure(null);
      } catch (err) {
        // A quiet re-read that fails leaves what is on screen: it was true a moment ago.
        if (quiet) return;
        const missing = err instanceof ApiError && (err.status === 404 || err.status === 400);
        if (!missing) reportError(err, { scope: "paynow-payment" });
        setFailure(missing ? "missing" : "error");
      }
    },
    [api, id],
  );

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      router.replace(`/login?next=${encodeURIComponent(`/checkout/paynow/${id}`)}`);
      return;
    }
    void load();
  }, [isLoaded, isSignedIn, load, router, id]);

  const waiting = payment?.status === "submitted";
  useEffect(() => {
    if (!waiting) return;
    const refresh = () => {
      if (!document.hidden) void load(true);
    };
    const timer = setInterval(refresh, POLL_MS);
    // Back from WhatsApp: ask at once rather than on the next tick.
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [waiting, load]);

  async function submit() {
    setSubmitting(true);
    setSubmitError(null);
    try {
      setPayment(await api.post<PaynowPaymentPage>(`/me/paynow/${id}/submit`, {}));
      window.scrollTo({ top: 0 });
    } catch (err) {
      reportError(err, { scope: "paynow-submit" });
      const body = err instanceof ApiError ? (err.body as CheckoutErrorBody) : null;
      setSubmitError(checkoutErrorMessage(body, "We couldn't send that to the studio. Please try again.", tz));
    } finally {
      setSubmitting(false);
    }
  }

  if (failure) {
    return (
      <CheckoutFrame centred>
        <EmptyState
          icon={QrCode}
          title={failure === "missing" ? "We couldn't find this payment" : "We couldn't load this payment"}
          description={
            failure === "missing"
              ? "It may belong to another account. Your own payments are on your account page."
              : "Nothing has been lost. Refresh the page to try again."
          }
          cta={{ href: "/account", label: "Go to my account" }}
        />
      </CheckoutFrame>
    );
  }
  if (!payment) {
    return (
      <CheckoutFrame>
        <ContentLoading label="Loading payment" />
      </CheckoutFrame>
    );
  }

  const whatsapp = payment.whatsapp && whatsappHref(payment.whatsapp.number, payment.whatsapp.message);

  return (
    <CheckoutFrame>
      <div className={cn(checkoutCardClass, "text-center")}>
        {payment.status === "awaiting" && (
          <>
            <h1 className="text-xl font-extrabold tracking-tight text-ink">Pay with PayNow</h1>
            <Summary payment={payment} />
            {payment.qr_url ? (
              <>
                {/* The frame is rounded, not the image: a scanner needs the QR's corner squares whole. */}
                <div className="mx-auto mt-5 w-full max-w-[280px] rounded-xl border border-ink/10 bg-white p-4">
                  {/* eslint-disable-next-line @next/next/no-img-element -- a studio's own upload, any size */}
                  <img src={payment.qr_url} alt="The studio's PayNow QR code" className="w-full" />
                </div>
                <ol className="mx-auto mt-5 max-w-sm list-decimal space-y-1.5 pl-5 text-left text-sm text-ink">
                  <li>
                    Scan the QR with your banking app. On this phone?{" "}
                    <a href={payment.qr_url} target="_blank" rel="noopener noreferrer" className="font-medium underline">
                      Open the QR
                    </a>
                    , save it, then choose it from your photos in your banking app.
                  </li>
                  <li>
                    Pay exactly <span className="font-semibold">{formatSgd(payment.amount_sgd)}</span>.
                  </li>
                  <li>Come back here and tell the studio you&apos;ve paid.</li>
                </ol>
                {submitError && (
                  <p role="alert" className="mt-4 text-sm text-error">
                    {submitError}
                  </p>
                )}
                <button type="button" onClick={submit} disabled={submitting} className={cn(BTN_PRIMARY, "mt-6 w-full")}>
                  {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                  I&apos;ve made the payment
                </button>
              </>
            ) : (
              <p className={cn(NOTE, "mt-5")}>
                The studio&apos;s PayNow QR isn&apos;t available right now. Cancel this payment and pay another way, or
                contact the studio.
              </p>
            )}
          </>
        )}

        {payment.status === "submitted" && (
          <>
            <StateIcon icon={Clock} className="bg-warning/15 text-warning" />
            <h1 className="text-xl font-extrabold tracking-tight text-ink">Waiting for the studio to confirm</h1>
            <Summary payment={payment} />
            <p className="mt-4 text-sm leading-relaxed text-muted">
              Your purchase isn&apos;t active yet. The studio checks that your payment arrived, then adds it to your
              account. Your receipt will be there too, under Receipts.
            </p>
            {whatsapp && (
              <>
                <a href={whatsapp} target="_blank" rel="noopener noreferrer" className={cn(BTN_PRIMARY, "mt-6 w-full")}>
                  <MessageCircle className="h-4 w-4" />
                  Tell the studio on WhatsApp
                </a>
                <p className="mt-2 text-xs text-muted">Opens WhatsApp with your message ready to send.</p>
              </>
            )}
            <Link href="/account" className={cn(BTN_SECONDARY, "mt-3 w-full")}>
              Go to my account
            </Link>
          </>
        )}

        {canCancelPaynow(payment) && (
          <>
            <button
              type="button"
              onClick={() => setAskingCancel(true)}
              disabled={submitting}
              className={cn(BTN_CANCEL, "mt-3 min-h-[48px] w-full")}
            >
              Cancel {paynowNoun(payment)}
            </button>
            {askingCancel && (
              <CancelPaynowSheet
                payment={payment}
                onCancelled={(cancelled) => {
                  setPayment(cancelled);
                  setAskingCancel(false);
                  window.scrollTo({ top: 0 });
                }}
                onStale={() => {
                  setAskingCancel(false);
                  toast.warning(CANCEL_REFUSED);
                  void load(true);
                }}
                onClose={() => setAskingCancel(false)}
              />
            )}
          </>
        )}

        {payment.status === "confirmed" && (
          <>
            <StateIcon icon={CheckCircle2} className="bg-sage/15 text-sage" />
            <h1 className="text-xl font-extrabold tracking-tight text-ink">Payment confirmed</h1>
            <Summary payment={payment} />
            <p className="mt-4 text-sm text-muted">It&apos;s on your account now.</p>
            <Link href="/account" className={cn(BTN_PRIMARY, "mt-6 w-full")}>
              Go to my account
            </Link>
          </>
        )}

        {payment.status === "rejected" && (
          <>
            <StateIcon icon={CircleAlert} className="bg-error/10 text-error" />
            <h1 className="text-xl font-extrabold tracking-tight text-ink">The studio couldn&apos;t find this payment</h1>
            <Summary payment={payment} />
            {payment.reject_reason && <p className={cn(NOTE, "mt-4 text-left")}>{payment.reject_reason}</p>}
            <p className="mt-4 text-sm text-muted">
              Nothing has been added to your account. If you did pay, message the studio with proof of your payment.
            </p>
            {whatsapp && (
              <a href={whatsapp} target="_blank" rel="noopener noreferrer" className={cn(BTN_PRIMARY, "mt-6 w-full")}>
                <MessageCircle className="h-4 w-4" />
                Message the studio
              </a>
            )}
            <Link href="/account" className={cn(BTN_SECONDARY, "mt-3 w-full")}>
              Go to my account
            </Link>
          </>
        )}

        {payment.status === "cancelled" && !wasReplaced(payment) && (
          <>
            <StateIcon icon={CircleAlert} className="bg-ink/5 text-muted" />
            <h1 className="text-xl font-extrabold tracking-tight text-ink">
              You cancelled this {paynowNoun(payment)}
            </h1>
            <Summary payment={payment} />
            <p className="mt-4 text-sm text-muted">
              Nothing was added to your account. If you did pay, message the studio with proof of your payment.
            </p>
            <Link href="/account" className={cn(BTN_PRIMARY, "mt-6 w-full")}>
              Go to my account
            </Link>
            {whatsapp && (
              <a href={whatsapp} target="_blank" rel="noopener noreferrer" className={cn(BTN_SECONDARY, "mt-3 w-full")}>
                <MessageCircle className="h-4 w-4" />
                Message the studio
              </a>
            )}
          </>
        )}

        {wasReplaced(payment) && (
          <>
            <StateIcon icon={CircleAlert} className="bg-ink/5 text-muted" />
            <h1 className="text-xl font-extrabold tracking-tight text-ink">This checkout was replaced</h1>
            <Summary payment={payment} />
            <p className="mt-4 text-sm text-muted">
              You started a newer checkout with the same promo code. If you already paid this one, please contact the
              studio.
            </p>
            <Link href="/account" className={cn(BTN_PRIMARY, "mt-6 w-full")}>
              Go to my account
            </Link>
          </>
        )}
      </div>
    </CheckoutFrame>
  );
}

function Summary({ payment }: { payment: PaynowPaymentPage }) {
  return (
    <div className="mt-2">
      <p className="break-words text-sm text-muted">{payment.item_name}</p>
      <p className="mt-1 text-3xl font-extrabold tabular-nums text-ink">{formatSgd(payment.amount_sgd)}</p>
    </div>
  );
}

function StateIcon({ icon: Icon, className }: { icon: typeof Clock; className: string }) {
  return (
    <div className={cn("mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full", className)}>
      <Icon className="h-6 w-6" aria-hidden />
    </div>
  );
}
