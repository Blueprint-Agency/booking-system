"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { getMemberToken, useMemberSession } from "@/lib/member-auth";
import { useAuthGate } from "@/components/auth/auth-gate";
import { fetchApi } from "@/lib/api-url";
import { cn } from "@/lib/utils";
import { reportError } from "@/lib/report-error";
import { checkoutErrorMessage } from "@/lib/checkout-messages";
import { blockedByPayments, NO_ONLINE_PAYMENTS, usePaymentWays } from "@/lib/online-payments";
import { nextPaymentStep, paidBy, payingBy, type PaymentWay } from "@/lib/online-payments-rule";
import { PaymentWayPicker } from "./payment-way-picker";
import { corporateRequestSentHref } from "@/lib/corporate-return";
import { usePageRestored } from "@/lib/use-page-restored";
import { BillToSheet } from "./bill-to-sheet";
import { asksBillTo } from "@/lib/bill-to-status";
import { useStudioZone } from "@/components/brand/brand-provider";

type BuyTarget =
  | { kind: "package"; packageKind: "class" | "pt" | "corporate"; packageId: string }
  | { kind: "workshop"; workshopId: string; tierId: string | null }
  | { kind: "merch"; merchId: string };

type AuthGateContext = "buy a package" | "book a workshop" | "buy merch";

/**
 * Purchase button. Gates on auth, then branches on the effective price:
 * above zero it pushes to the /checkout review page (order summary, Promo
 * Code, Pay); at zero it POSTs straight to the checkout endpoint, which the
 * BE grants immediately (free trial / free workshop / a package a Promotion
 * drives to $0) and lands on the confirmation page.
 *
 * Signed out, the login modal sends the user to sign in and then on to the
 * review page when the purchase has one, or back to `gateHref` (the page they
 * were on) when it does not: merch, a $0 item, and any purchase with a
 * `beforeProceed` step, which only that page can show.
 *
 * Every purchase but a trial is billed to the member's Billing details, free ones included.
 * The review page asks for them itself; the direct path asks first, in
 * a sheet over the page (`BillToSheet`), and buys once the member confirms. A
 * trial asks for none, so its direct path buys at once.
 *
 * A studio that takes no online payments gets a sentence in place of a
 * paid button — a button that can only be refused is worse than being told.
 * A $0 purchase keeps its button: it never reaches the payment provider.
 */
export function BuyButton({
  target,
  context,
  gateHref,
  priceSgd,
  requiresReview = false,
  trial = false,
  className,
  children,
  loadingLabel = "Redirecting…",
  itemName,
  beforeProceed,
}: {
  target: BuyTarget;
  context: AuthGateContext;
  gateHref: string;
  /** Effective price — what the member actually pays. Decides the branch. */
  priceSgd: string | number;
  /**
   * The purchase needs a choice only the review page can take — an Unlimited
   * Plan's Home studio. The price does not decide: a Promotion that drives the
   * plan to $0 would otherwise post straight to the grant with no Location and be
   * refused, leaving a free plan nobody can buy.
   */
  requiresReview?: boolean;
  /** The package is a trial, which is bought without Billing details. */
  trial?: boolean;
  className?: string;
  children: React.ReactNode;
  loadingLabel?: string;
  /** What is being bought, named in the Billing details sheet. */
  itemName?: string;
  /**
   * A step the member takes once signed in and before the purchase goes on —
   * a trial's studio terms to accept. Called with the rest of the purchase,
   * which it runs once they accept and drops if they back out.
   */
  beforeProceed?: (proceed: () => void) => void;
}) {
  const tz = useStudioZone();
  const router = useRouter();
  const getToken = getMemberToken;
  const { isSignedIn } = useMemberSession();
  const { requireAuth, gate } = useAuthGate(context);
  const [busy, setBusy] = useState(false);
  usePageRestored(() => setBusy(false));
  const [error, setError] = useState<string | null>(null);
  // The direct path asks who the purchase is billed to before it buys.
  const [askingBillTo, setAskingBillTo] = useState(false);
  const paymentWays = usePaymentWays();
  const onlinePayments = paymentWays && (paymentWays.card || paymentWays.paynow);
  const [pickedWay, setPickedWay] = useState<PaymentWay>("card");
  const way = payingBy(paymentWays, pickedWay);
  const free = Number(priceSgd) <= 0;

  async function start(billingDetailsId?: string) {
    setBusy(true);
    setError(null);
    try {
      const token = await getToken();
      const endpoint = `/me/checkout/${target.kind}`;
      const item =
        target.kind === "workshop"
          ? { workshop_id: target.workshopId, workshop_tier_id: target.tierId }
          : target.kind === "merch"
            ? { merch_id: target.merchId }
            : { package_kind: target.packageKind, package_id: target.packageId };
      const body = { ...item, billing_details_id: billingDetailsId, ...paidBy(way) };

      const res = await fetchApi(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const data = await res.json();

      if (!res.ok) {
        reportError(new Error(`checkout ${res.status}`), {
          scope: "checkout",
          endpoint,
          status: res.status,
          body: data,
        });
        setError(checkoutErrorMessage(data, "Could not start checkout. Please try again.", tz));
        setBusy(false);
        setAskingBillTo(false);
        return;
      }

      // Free path — BE granted immediately (free trial package / free workshop).
      if (data.outcome === "granted") {
        if (target.kind === "workshop" && data.booking_id) {
          router.push(
            `/booking/confirmation?type=workshop&workshop_id=${target.workshopId}&booking_id=${data.booking_id}`,
          );
        } else if (target.kind === "merch") {
          router.push("/booking/confirmation?type=merch");
        } else if (target.kind === "package" && data.corporate_request_id) {
          // A corporate package grants no package: the request is what was bought.
          router.push(corporateRequestSentHref(target.packageId));
        } else if (target.kind === "package" && data.client_package_id) {
          router.push(
            `/booking/confirmation?type=package&package_id=${target.packageId}&package_kind=${target.packageKind}`,
          );
        } else {
          router.push("/account");
        }
        return;
      }

      const next = nextPaymentStep(data);
      if (!next) {
        setError("Could not start checkout. Please try again.");
        setBusy(false);
        setAskingBillTo(false);
        return;
      }
      if (next.way === "paynow") router.push(next.href);
      else window.location.href = next.href;
    } catch (err) {
      reportError(err, { scope: "checkout", kind: target.kind });
      setError("Network error. Please try again.");
      setBusy(false);
      setAskingBillTo(false);
    }
  }

  if (blockedByPayments(onlinePayments, priceSgd)) {
    return <p className="text-sm text-muted text-center">{NO_ONLINE_PAYMENTS}</p>;
  }

  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          // Merch has no order-summary page to review: one item, no Promo Code,
          // no choices — straight to the provider (or straight to the order, if
          // the studio priced it at zero).
          // A NaN price reads as paid on purpose — bad catalogue data must never
          // grant something for free.
          const review =
            target.kind !== "merch" && (requiresReview || !(Number(priceSgd) <= 0))
              ? target.kind === "workshop"
                ? `/checkout?workshop=${target.workshopId}${target.tierId ? `&tier=${target.tierId}` : ""}`
                : `/checkout?package=${target.packageId}&kind=${target.packageKind}`
              : null;
          if (!isSignedIn) {
            // Signed in, a purchase with a review step lands on it (§7, PAY-01);
            // anything else comes back to the page it was bought from. A step
            // the member must take first (a trial's terms) lives on that page,
            // so a purchase with one always comes back to it.
            requireAuth(beforeProceed ? gateHref : (review ?? gateHref));
            return;
          }
          if (busy) return;
          const proceed = () => {
            if (review) {
              setBusy(true);
              router.push(review);
              return;
            }
            setError(null);
            if (asksBillTo({ trial })) setAskingBillTo(true);
            else void start();
          };
          if (beforeProceed) beforeProceed(proceed);
          else proceed();
        }}
        className={cn(
          className,
          busy && "opacity-70 cursor-wait",
          "inline-flex items-center justify-center gap-2",
        )}
      >
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        {busy ? loadingLabel : children}
      </button>
      {error && (
        <p role="alert" className="text-xs text-error mt-2 text-center">{error}</p>
      )}
      {askingBillTo && (
        <BillToSheet
          item={itemName}
          confirmLabel={free ? "Confirm your free purchase" : "Continue to payment"}
          busy={busy}
          onConfirm={(id) => void start(id)}
          onClose={() => setAskingBillTo(false)}
        >
          {!free && <PaymentWayPicker ways={paymentWays} value={way} onChange={setPickedWay} className="mt-5" />}
        </BillToSheet>
      )}
      {gate}
    </>
  );
}
