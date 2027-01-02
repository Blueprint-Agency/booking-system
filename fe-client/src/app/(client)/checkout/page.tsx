"use client";

import { useState, Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { ContentLoading } from "@/components/ui/content-loading";
import { Lock, ShoppingCart, Tag, Check, AlertCircle, MapPin } from "lucide-react";
import { cn, formatSgd, formatDurationMonths } from "@/lib/utils";
import { Avatar } from "@/components/ui/avatar";
import { CheckoutFrame, checkoutCardClass } from "@/components/checkout/checkout-frame";
import { EmptyState } from "@/components/ui/empty-state";
import { BTN_PRIMARY } from "@/components/ui/styles";
import { getMemberToken, useMemberSession } from "@/lib/member-auth";
import { fetchApi } from "@/lib/api-url";
import { ERROR_CODES } from "@/lib/error-codes";
import { checkoutErrorMessage, NO_INSTRUCTOR_OFFERED, promoCodeNotNeeded } from "@/lib/checkout-messages";
import { blockedByPayments, NO_ONLINE_PAYMENTS, usePaymentWays } from "@/lib/online-payments";
import { nextPaymentStep, paidBy, payingBy, type PaymentWay } from "@/lib/online-payments-rule";
import { PaymentWayPicker } from "@/components/checkout/payment-way-picker";
import { readCheckoutItem } from "@/lib/checkout-read";
import { cancelledNotice } from "@/lib/checkout-return";
import { offersCrossLocation } from "@/lib/cross-location-offer";
import { useInstructors, useLocations } from "@/lib/classes";
import { CrossLocationBlock } from "@/components/checkout/cross-location-block";
import { AddOnCheckout } from "@/components/checkout/add-on-checkout";
import { PayButton, StripeFootnote } from "@/components/checkout/pay-button";
import { PartPaymentBlock } from "@/components/checkout/part-payment-block";
import { PartPaymentUnchecked } from "@/components/checkout/part-payment-unchecked";
import { BillingDetailsPicker } from "@/components/checkout/billing-details-picker";
import { asksBillTo, billToPayLabel, type BillToStatus } from "@/lib/bill-to-status";
import { usePartPaymentOptions } from "@/lib/open-purchases";
import { useClientPackages } from "@/lib/use-client-packages";
import { usePageRestored } from "@/lib/use-page-restored";
import { tierEffectivePrice, type ApiWorkshopDetail, type ApiWorkshopTier } from "@/lib/workshops";
import { isTrialPackage, type ApiClassPackage, type ApiPtPackage } from "@/lib/packages";
import type { ApiCorporatePackage } from "@/lib/corporate";
import { corporateRequestSentHref } from "@/lib/corporate-return";
import { useStudioZone } from "@/components/brand/brand-provider";

// Any catalogue entry the checkout can hold; all are snake_case wire shapes.
type PackageInfo =
  | ({ _kind: "class" } & ApiClassPackage)
  | ({ _kind: "pt" } & ApiPtPackage)
  | ({ _kind: "corporate" } & ApiCorporatePackage);

type PackageKind = PackageInfo["_kind"];
const isPackageKind = (v: string | null): v is PackageKind =>
  v === "class" || v === "pt" || v === "corporate";

/**
 * "1 day" / "90 days" — the review step states the validity before the member
 * pays. The days run from the first booking, not from purchase (§3).
 */
const validityPhrase = (days: number) => (days === 1 ? "1 day" : `${days} days`);

function subtitleForPackage(pkg: PackageInfo): string {
  if (pkg._kind === "corporate") {
    // No credits: paying sends the request, and the rest is arranged on WhatsApp (§6.2).
    return "Paying sends your request. We'll arrange the date, place and instructor with you on WhatsApp.";
  }
  if (pkg._kind === "pt") {
    return `${pkg.num_sessions} private sessions · valid ${validityPhrase(pkg.validity_days)} from your first scheduled session`;
  }
  if (pkg.kind === "credit_bundle" || pkg.kind === "trial") {
    return `${pkg.credits} credit${pkg.credits === 1 ? "" : "s"} · valid ${validityPhrase(pkg.validity_days ?? 0)} from your first class`;
  }
  const duration = pkg.duration_months != null ? formatDurationMonths(pkg.duration_months) : "?";
  return `Unlimited classes · ${duration}`;
}

function CheckoutContent() {
  const tz = useStudioZone();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { isSignedIn, isLoaded } = useMemberSession();
  const getToken = getMemberToken;

  const packageId = searchParams.get("package");
  const kindParam = searchParams.get("kind");
  const packageKind: PackageKind = isPackageKind(kindParam) ? kindParam : "class";
  // A corporate package is paid whole at its price: no Promo Code, no part payment (§6.2).
  const isCorporate = packageKind === "corporate";
  const workshopId = searchParams.get("workshop");
  const tierId = searchParams.get("tier");
  const cancelled = cancelledNotice(searchParams);
  // The standalone Add-On purchase is this same page, entered with the target
  // plan's id (§12). Entered without one — a member who holds no plan followed
  // the link anyway — the block states the precondition rather than 404ing.
  const isAddOnOnly = searchParams.has("add_on");
  const addOnPlanId = searchParams.get("add_on") || null;
  const mode: "package" | "workshop" | "add_on" = isAddOnOnly
    ? "add_on"
    : workshopId
      ? "workshop"
      : "package";

  const [pkg, setPkg] = useState<PackageInfo | null>(null);
  const [workshop, setWorkshop] = useState<ApiWorkshopDetail | null>(null);
  const [selectedTier, setSelectedTier] = useState<ApiWorkshopTier | null>(null);
  const [loadingPkg, setLoadingPkg] = useState(true);
  const [pkgError, setPkgError] = useState<string | null>(null);
  // The read itself failed: whether the item exists is not known, so the page
  // offers it again (`attempt`) rather than calling it missing.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retryLoad = () => {
    setLoadFailed(false);
    setLoadingPkg(true);
    setAttempt((n) => n + 1);
  };

  const [promoInput, setPromoInput] = useState("");
  const [promoApplied, setPromoApplied] = useState<{ code: string; discountSgd: number; label: string } | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promoLoading, setPromoLoading] = useState(false);

  const [redirecting, setRedirecting] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  usePageRestored(() => setRedirecting(false));

  // Home studio (§12). Only an Unlimited Plan carries one. A member may hold
  // plans homed at different Locations (be/docs/adr/0010), so there is always a
  // choice; one already holding a plan starts from that plan's Location.
  const [homeLocationId, setHomeLocationId] = useState<string | null>(null);
  const { data: locations, loading: locationsLoading } = useLocations();
  const { unlimitedLocation, crossLocation, loading: packagesLoading } = useClientPackages();
  // The Add-On taken with the plan (§5). A plan bought now has its whole
  // Duration ahead of it whether its clock starts today or it waits Dormant, so
  // it prices at the stored Duration with no remainder — a commented mirror of
  // `priceCrossLocationForNewPlan`, which is what the charge is actually built from.
  const [addOn, setAddOn] = useState(false);
  // Part Payment — off unless the member ticks it, and absent entirely
  // unless the studio offers it. `partAmount` is a string because it is what
  // the member is typing; the server decides whether it is allowed.
  const partPayment = usePartPaymentOptions();
  // How this studio takes payment: by card, by its own PayNow QR, or not at
  // all. A total above zero at a studio that takes neither gets a sentence
  // instead of a Pay button.
  const paymentWays = usePaymentWays();
  const onlinePayments = paymentWays && (paymentWays.card || paymentWays.paynow);
  const [pickedWay, setPickedWay] = useState<PaymentWay>("card");
  const [partChecked, setPartChecked] = useState(false);
  const [partAmount, setPartAmount] = useState("");
  const isUnlimited = pkg?._kind === "class" && pkg.kind === "unlimited";
  const pickedLocationId = homeLocationId ?? unlimitedLocation?.id ?? null;
  const chosenLocation = isUnlimited
    ? locations?.find((l) => l.id === pickedLocationId) ?? null
    : null;
  const needsHomeStudio = isUnlimited && !chosenLocation;
  const addOnOffered =
    isUnlimited && offersCrossLocation(locations, chosenLocation?.id ?? null, crossLocation.rateSgd);
  // Never kept ticked out of sight: a box no longer shown is one the member can't untick.
  if (addOn && !addOnOffered) setAddOn(false);

  // The instructor an Instructor-Bound PT package's sessions will be with. Only
  // a bound package asks; an open one shows nothing and sends nothing, and the
  // backend refuses a pick that arrives on one either way.
  const [instructorId, setInstructorId] = useState<string | null>(null);
  const isBoundPt = pkg?._kind === "pt" && pkg.instructor_bound;
  const { data: instructors, refresh: refreshInstructors } = useInstructors();
  // A pick the studio has stopped offering since is no pick.
  const pickedInstructor = (isBoundPt && instructors?.find((i) => i.id === instructorId)) || null;
  const needsInstructor = isBoundPt && !pickedInstructor;
  const noneOffered = isBoundPt && instructors?.length === 0;

  // Who the purchase is billed to: one of the member's Billing details,
  // printed on the Receipt as Bill to. The picker selects the default. Every
  // purchase takes one, a corporate package included, except a trial.
  const [billingDetailsId, setBillingDetailsId] = useState<string | null>(null);
  const [billToStatus, setBillToStatus] = useState<BillToStatus>("loading");
  const wantsBillTo = asksBillTo({
    trial: pkg !== null && pkg._kind !== "corporate" && isTrialPackage(pkg),
    addOn: isUnlimited && addOn,
  });
  const needsBillTo = wantsBillTo && !billingDetailsId;

  // Fetch package or workshop details from the catalogue. Only a workshop's
  // depend on the session: a package is not read again once that is known.
  const sessionRead = mode === "workshop" && isLoaded;
  const asMember = mode === "workshop" && isSignedIn;
  useEffect(() => {
    if (mode === "workshop") {
      if (!workshopId) { setLoadingPkg(false); return; }
      // Workshops are members-only: a signed-out visitor gets the sign-in
      // prompt below, and the workshop is read with the session token.
      if (!sessionRead) return;
      if (!asMember) { setLoadingPkg(false); return; }
      getToken()
        .then(token => fetchApi(`/me/workshops/${workshopId}`, { headers: { Authorization: `Bearer ${token}` } }))
        .then(r => readCheckoutItem<ApiWorkshopDetail>(r))
        .then((data) => {
          if (!data?.id) { setPkgError("Workshop not found."); return; }
          setWorkshop(data);
          const fallback = data.tiers[0] ?? null;
          const chosen = tierId ? data.tiers.find(t => t.id === tierId) ?? fallback : fallback;
          if (!chosen) { setPkgError("Workshop has no tiers available."); return; }
          setSelectedTier(chosen);
        })
        .catch(() => setLoadFailed(true))
        .finally(() => setLoadingPkg(false));
      return;
    }
    if (!packageId) {
      setLoadingPkg(false);
      return;
    }
    if (packageKind === "corporate") {
      fetchApi("/public/corporate-packages")
        .then(r => readCheckoutItem<{ corporate_packages?: ApiCorporatePackage[] }>(r))
        .then((data) => {
          const found = data?.corporate_packages?.find((p) => p.id === packageId);
          if (!found) setPkgError("Package not found.");
          else setPkg({ _kind: "corporate", ...found });
        })
        .catch(() => setLoadFailed(true))
        .finally(() => setLoadingPkg(false));
      return;
    }
    fetchApi("/public/packages")
      .then(r => readCheckoutItem<{ class_packages?: ApiClassPackage[]; pt_packages?: ApiPtPackage[] }>(r))
      .then((data) => {
        const found: PackageInfo | undefined =
          packageKind === "class"
            ? data?.class_packages
                ?.filter((p) => p.id === packageId)
                .map((p) => ({ _kind: "class" as const, ...p }))[0]
            : data?.pt_packages
                ?.filter((p) => p.id === packageId)
                .map((p) => ({ _kind: "pt" as const, ...p }))[0];
        if (!found) setPkgError("Package not found.");
        else setPkg(found);
      })
      .catch(() => setLoadFailed(true))
      .finally(() => setLoadingPkg(false));
  }, [mode, packageId, packageKind, workshopId, tierId, sessionRead, asMember, getToken, attempt]);

  async function applyPromo() {
    const code = promoInput.trim();
    if (!code) return;
    setPromoLoading(true);
    setPromoError(null);
    try {
      // /me/* routes require the session token — without it the BE 401s and the
      // promo would always read as invalid.
      const token = await getToken();
      const res = await fetchApi("/me/checkout/validate-promo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        // The product travels with the code — the server cannot answer the
        // scope case without it, and a green tick it would contradict seconds
        // later at checkout is worse than no tick.
        body: JSON.stringify({
          code,
          ...(mode === "workshop"
            ? { workshop_id: workshopId, workshop_tier_id: selectedTier?.id }
            : { package_kind: packageKind, package_id: packageId }),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.valid) {
        // Five of the six reasons are specific; the server writes the sentence
        // and this never derives one. Unknown and archived share theirs.
        setPromoError(data.message ?? "Could not validate code. Try again.");
        setPromoApplied(null);
      } else {
        setPromoApplied({
          code: data.code,
          discountSgd: Number(data.discount_sgd),
          label: data.label,
        });
      }
    } catch {
      setPromoError("Could not validate code. Try again.");
    } finally {
      setPromoLoading(false);
    }
  }

  // `partSgd` is what the member wants on this card, or null for the whole
  // price — which is every checkout that leaves Part Payment unticked. It is
  // passed in rather than read from state because the total it was typed
  // against is only computed further down, past the loading and sign-in gates.
  async function handleProceed(partSgd: number | null, way: PaymentWay) {
    setRedirecting(true);
    setCheckoutError(null);
    try {
      const token = await getToken();
      const endpoint = mode === "workshop" ? "/me/checkout/workshop" : "/me/checkout/package";
      const part = partSgd == null ? {} : { part_payment_sgd: partSgd };
      const body = mode === "workshop"
        ? {
            workshop_id: workshopId,
            workshop_tier_id: selectedTier?.id,
            promo_code: promoApplied?.code,
            billing_details_id: billingDetailsId ?? undefined,
            ...part,
          }
        : isCorporate
          // The package and who it is billed to, nothing else: the server
          // refuses a code or a part payment on a corporate package rather
          // than ignoring it.
          ? { package_kind: packageKind, package_id: packageId, billing_details_id: billingDetailsId ?? undefined }
          : {
            ...part,
            package_kind: packageKind,
            package_id: packageId,
            promo_code: promoApplied?.code,
            location_id: chosenLocation?.id,
            // Only ever sent for a bound PT package — the server refuses a pick
            // on anything else rather than ignoring it.
            instructor_id: pickedInstructor?.id,
            cross_location_add_on: isUnlimited && addOn,
            billing_details_id: wantsBillTo ? billingDetailsId ?? undefined : undefined,
          };
      const res = await fetchApi(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ ...body, ...paidBy(way) }),
      });
      const data = await res.json();
      if (!res.ok) {
        // The server refuses a bad code rather than charging full price. Drop
        // the code from the screen at the same time, so the interface can never
        // show it accepted while the purchase was refused for it.
        if (data.error === ERROR_CODES.promo_code_invalid) {
          setPromoApplied(null);
          setPromoError(data.message ?? "That code can't be used on this purchase.");
        } else {
          // Switched off while this page was open: the picker drops them.
          if (data.error === ERROR_CODES.instructor_not_active) void refreshInstructors();
          // The server writes the sentence for a refused Part Payment amount —
          // it is the only side that knows the balance — so print it rather
          // than deriving a second, quieter version of the same rule.
          setCheckoutError(
            checkoutErrorMessage(data, "Could not start checkout. Please try again.", tz),
          );
        }
        setRedirecting(false);
        return;
      }
      // Free path: BE returned an immediate grant (free trial package, or free workshop).
      if (data.outcome === "granted") {
        if (mode === "workshop" && data.booking_id) {
          router.push(`/booking/confirmation?type=workshop&workshop_id=${workshopId}&booking_id=${data.booking_id}`);
        } else if (mode === "package" && packageId && data.corporate_request_id) {
          router.push(corporateRequestSentHref(packageId));
        } else if (mode === "package" && data.client_package_id) {
          router.push(`/booking/confirmation?type=package&package_id=${packageId}&package_kind=${packageKind}`);
        } else {
          router.push(`/account`);
        }
        return;
      }
      const next = nextPaymentStep(data);
      if (!next) {
        setCheckoutError("Could not start checkout. Please try again.");
        setRedirecting(false);
        return;
      }
      if (next.way === "paynow") router.push(next.href);
      else window.location.href = next.href;
    } catch {
      setCheckoutError("Network error. Please try again.");
      setRedirecting(false);
    }
  }

  if (!isLoaded || loadingPkg) {
    return (
      <CheckoutFrame>
        <ContentLoading label="Loading checkout" />
      </CheckoutFrame>
    );
  }

  const hasItem =
    mode === "add_on"
      ? true
      : mode === "workshop"
        ? Boolean(workshop && selectedTier)
        : Boolean(pkg);
  // A signed-out workshop checkout never reads the workshop (members-only),
  // so it has no item yet: it falls through to the sign-in prompt below.
  const awaitingSignIn = mode === "workshop" && isLoaded && !isSignedIn;
  if (!awaitingSignIn && loadFailed && !hasItem) {
    return (
      <CheckoutFrame centred>
        <div role="alert" className="text-center">
          <EmptyState
            icon={AlertCircle}
            title={mode === "workshop" ? "We couldn't load this workshop" : "We couldn't load this package"}
            description="Please try again in a moment. You haven't been charged."
          />
          <button type="button" onClick={retryLoad} className={BTN_PRIMARY}>
            Try again
          </button>
        </div>
      </CheckoutFrame>
    );
  }
  if (!awaitingSignIn && (pkgError || !hasItem)) {
    return (
      <CheckoutFrame centred>
        <EmptyState
          icon={ShoppingCart}
          title="Nothing to check out"
          description={pkgError ?? "Pick a package or workshop to get started."}
          cta={{ href: mode === "workshop" ? "/workshops" : "/packages", label: mode === "workshop" ? "Browse workshops" : "Browse packages" }}
        />
      </CheckoutFrame>
    );
  }

  if (isLoaded && !isSignedIn) {
    const next = typeof window !== "undefined"
      ? window.location.pathname + window.location.search
      : "/checkout";
    const loginHref = `/login?next=${encodeURIComponent(next)}`;
    const registerHref = `/register?next=${encodeURIComponent(next)}`;
    return (
      <CheckoutFrame centred>
        <div className={cn(checkoutCardClass, "text-center py-10 sm:py-12")}>
          <div className="w-14 h-14 rounded-full bg-accent/10 flex items-center justify-center mx-auto mb-5">
            <Lock className="w-6 h-6 text-accent-deep" />
          </div>
          <h1 className="text-2xl font-extrabold tracking-tight text-ink mb-2">Please log in to continue</h1>
          <p className="text-sm text-muted mb-6 leading-relaxed">
            You need an account before you can{" "}
            {mode === "workshop" ? "book a workshop" : mode === "add_on" ? "buy an add-on" : "buy a package"}.
            Log in, or create one in under a minute.
          </p>
          <div className="flex flex-col sm:flex-row gap-2.5 justify-center">
            <Link href={loginHref} className="flex-1 inline-flex min-h-[44px] items-center justify-center px-5 py-2.5 text-sm font-bold text-inverse bg-accent rounded-full hover:bg-accent-deep dark:hover:bg-accent/85 transition-colors">
              Log in
            </Link>
            <Link href={registerHref} className="flex-1 inline-flex min-h-[44px] items-center justify-center px-5 py-2.5 text-sm font-bold text-ink border border-ink/15 rounded-full hover:bg-warm transition-colors">
              Sign up
            </Link>
          </div>
        </div>
      </CheckoutFrame>
    );
  }

  // Same page, different item: an Add-On bought against a plan already held has
  // no catalogue entry, no Home studio to pick and nothing a Promo Code can
  // discount (§5), so it renders its own body below the shared gates.
  if (mode === "add_on") return <AddOnCheckout planId={addOnPlanId} />;

  const itemName = mode === "workshop"
    ? `${workshop!.name} — ${selectedTier!.name}`
    : pkg!.name;
  const subtitle = mode === "workshop"
    ? (selectedTier!.description ?? `${selectedTier!.day_ids.length} session${selectedTier!.day_ids.length === 1 ? "" : "s"} included`)
    : subtitleForPackage(pkg!);
  // The total charged IS the (post-promo) listed price — no tax is added on top
  // (the studio is not GST-registered). Mirrors the BE charge math exactly
  // (be/src/routes/client/purchases.ts) so the shown total equals the Stripe charge.
  const baseCents = Math.round(
    parseFloat(
      mode === "workshop"
        ? tierEffectivePrice(selectedTier!).amount
        : pkg!._kind === "corporate"
          ? pkg!.price_sgd // no Promotion applies to a corporate package
          : pkg!.effective_price_sgd,
    ) * 100,
  );
  const noCodeNeeded = promoCodeNotNeeded(baseCents);
  const discountCents = promoApplied
    ? Math.min(Math.round(promoApplied.discountSgd * 100), baseCents)
    : 0;
  const addOnMonths = pkg?._kind === "class" ? pkg.duration_months ?? 0 : 0;
  // A commented mirror of `crossLocationPriceSgd`, so the breakdown adds up to
  // what the server will charge. The server still prices the session.
  const addOnCents =
    isUnlimited && addOn ? Math.round(Number(crossLocation.rateSgd) * 100) * addOnMonths : 0;
  // The Add-On is its own money beside the plan's, never folded into it — a
  // Promo Code discounts the plan line only (§5).
  const totalCents = baseCents - discountCents + addOnCents;
  const price = baseCents / 100;
  const discount = discountCents / 100;
  const grandTotal = totalCents / 100;
  // What goes on this card. Null is the whole price — every checkout that
  // leaves Part Payment unticked, and every studio that does not offer it.
  const splitting = partPayment.enabled && partChecked;
  const typedPart = Number(partAmount.trim());
  const partIsValid = partAmount.trim() !== "" && Number.isFinite(typedPart) && typedPart > 0;
  // An empty or half-typed box **blocks the button**; it must never fall back to
  // the whole price. `Number("")` is 0, so a member who cleared the field to
  // retype it would otherwise be charged the full amount, under a panel still
  // promising them that nothing would be granted until they paid the rest.
  const payingNow = splitting && partIsValid ? typedPart : null;
  const partBlocked = splitting && !partIsValid;
  const way = payingBy(paymentWays, pickedWay, splitting);

  return (
    <div id="checkout">
      <CheckoutFrame title="Checkout">
        <div className="space-y-5">

          {cancelled && (
            <div className="flex items-start gap-3 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-ink">
              <AlertCircle className="h-4 w-4 text-warning shrink-0 mt-0.5" />
              <span>{cancelled} You can try again below.</span>
            </div>
          )}

          {/* Purchase summary card */}
          <div className={checkoutCardClass}>
            <h2 className="text-sm font-semibold text-muted mb-3">Purchase summary</h2>

            <div className="flex gap-3 items-start pb-4 border-b border-ink/5">
              <div className="flex-1 min-w-0">
                <p className="text-base font-semibold text-ink break-words">{itemName}</p>
                <p className="text-xs text-muted mt-1">{subtitle}</p>
              </div>
              <p className="text-base font-bold text-ink shrink-0 tabular-nums">{formatSgd(price)}</p>
            </div>

            {/* Home studio — an Unlimited Plan covers one Location, chosen here. */}
            {isUnlimited && (
              <div className="mt-4 pb-4 border-b border-ink/5">
                <p className="text-sm font-medium text-ink mb-1">Home studio</p>
                {packagesLoading || locationsLoading ? (
                  <p className="text-xs text-muted py-3">Loading…</p>
                ) : !locations?.length ? (
                  // useLocations swallows a failed fetch into an empty list. Without
                  // this, Pay sits disabled above a picker with nothing to click.
                  <p className="text-sm text-error py-2">
                    We couldn&apos;t load the studios. Refresh the page and try again.
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-muted mb-3">
                      This plan covers one studio. Pick the one you&apos;ll practise at.
                      {unlimitedLocation && (
                        <>
                          {" "}You already have a plan at {unlimitedLocation.name}; this one can be
                          for any studio.
                        </>
                      )}
                    </p>
                    <div className="space-y-2">
                      {locations.map((loc) => (
                        <label
                          key={loc.id}
                          className={cn(
                            "flex items-start gap-3 rounded-xl border px-4 py-3 cursor-pointer transition-colors",
                            pickedLocationId === loc.id
                              ? "border-accent-deep bg-accent/10"
                              : "border-ink/10 hover:border-accent",
                          )}
                        >
                          <input
                            type="radio"
                            name="home-studio"
                            value={loc.id}
                            checked={pickedLocationId === loc.id}
                            onChange={() => setHomeLocationId(loc.id)}
                            className="mt-0.5 h-4 w-4 border-ink/30 text-accent focus:ring-accent"
                          />
                          <span className="min-w-0">
                            <span className="block text-sm font-medium text-ink">{loc.name}</span>
                            {loc.address && (
                              <span className="mt-0.5 flex items-start gap-1 text-xs text-muted">
                                <MapPin className="h-3 w-3 shrink-0 mt-0.5" />
                                {loc.address}
                              </span>
                            )}
                          </span>
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Your instructor — an Instructor-Bound PT package is sold tied to
                one coach, chosen here. An unbound package renders nothing at
                all, so the two kinds of package stay visibly distinct. */}
            {isBoundPt && (
              <div className="mt-4 pb-4 border-b border-ink/5">
                <p className="text-sm font-medium text-ink mb-1">Your instructor</p>
                {!instructors ? (
                  <p className="text-xs text-muted py-3">Loading…</p>
                ) : noneOffered ? (
                  // Without it, Pay sits disabled above a picker with nothing to
                  // click and no reason.
                  <p className="text-sm text-error py-2">{NO_INSTRUCTOR_OFFERED.reason}</p>
                ) : (
                  <>
                    <p className="text-xs text-muted mb-3">
                      Every session in this package is with the instructor you pick.
                    </p>
                    <div className="space-y-2">
                      {instructors.map((ins) => (
                        <label
                          key={ins.id}
                          className={cn(
                            "flex items-start gap-3 rounded-xl border px-4 py-3 cursor-pointer transition-colors",
                            instructorId === ins.id
                              ? "border-accent-deep bg-accent/10"
                              : "border-ink/10 hover:border-accent",
                          )}
                        >
                          <input
                            type="radio"
                            name="bound-instructor"
                            value={ins.id}
                            checked={instructorId === ins.id}
                            onChange={() => setInstructorId(ins.id)}
                            className="mt-0.5 h-4 w-4 border-ink/30 text-accent focus:ring-accent"
                          />
                          <Avatar
                            name={ins.name}
                            photoUrl={ins.photo_url}
                            photoOnly
                            className="h-10 w-10 bg-ink/[0.08]"
                          />
                          <span className="min-w-0">
                            <span className="block text-sm font-medium text-ink">{ins.name}</span>
                            {ins.bio && (
                              <span className="mt-0.5 block text-xs text-muted line-clamp-2">{ins.bio}</span>
                            )}
                          </span>
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Cross-Location Add-On — disabled until a studio is picked (§12),
                and absent where the studio has no other location to add. Held
                back until the rate has loaded, so it never quotes S$0. */}
            {addOnOffered && !packagesLoading && (
              <CrossLocationBlock
                rateSgd={crossLocation.rateSgd}
                months={addOnMonths}
                otherLocations={(locations ?? [])
                  .filter((l) => l.id !== chosenLocation?.id)
                  .map((l) => l.name)}
                checked={addOn}
                onChange={setAddOn}
                disabledReason={chosenLocation ? null : "no_home_location"}
              />
            )}

            {/* Bill to — the member's Billing details, the default selected. Not on a trial. */}
            {wantsBillTo && (
              <BillingDetailsPicker value={billingDetailsId} onChange={setBillingDetailsId} onStatus={setBillToStatus} />
            )}

            {/* Promo code — never on a corporate package (§6.2), and nothing to
                type one for on an item that is already free. */}
            {!isCorporate && noCodeNeeded && <p className="mt-4 text-sm text-muted">{noCodeNeeded}</p>}
            {!isCorporate && !noCodeNeeded && (
            <div className="mt-4">
              {promoApplied ? (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-accent-deep/30 bg-accent/10 px-4 py-3 text-sm">
                  <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 text-ink">
                    <Check className="h-4 w-4 shrink-0 text-accent-deep" />
                    <span className="font-mono font-medium">{promoApplied.code}</span>
                    <span className="text-muted">— {formatSgd(promoApplied.discountSgd)} off</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => { setPromoApplied(null); setPromoInput(""); }}
                    className="min-h-[32px] text-xs text-muted hover:text-ink underline"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <>
                  <label htmlFor="promo-code" className="block text-sm font-medium text-ink mb-1.5">
                    Promo code <span className="font-normal text-muted">(optional)</span>
                  </label>
                  <div className="flex gap-2">
                    <div className="relative flex-1 min-w-0">
                      <Tag className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted" />
                      <input
                        id="promo-code"
                        type="text"
                        autoComplete="off"
                        aria-invalid={promoError ? true : undefined}
                        aria-describedby={promoError ? "promo-code-error" : undefined}
                        value={promoInput}
                        onChange={(e) => { setPromoInput(e.target.value); if (promoError) setPromoError(null); }}
                        onKeyDown={(e) => e.key === "Enter" && applyPromo()}
                        placeholder="Enter code"
                        className="min-h-[44px] rounded-xl border border-ink/10 bg-paper pl-9 pr-4 py-3 text-sm w-full uppercase placeholder:normal-case focus:border-accent focus:outline-none transition-colors"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={applyPromo}
                      disabled={promoLoading || !promoInput.trim()}
                      className="shrink-0 min-h-[44px] rounded-xl border border-ink/10 px-4 py-3 text-sm font-medium hover:border-accent transition-colors disabled:opacity-50"
                    >
                      Apply
                    </button>
                  </div>
                  {promoError && (
                    <p id="promo-code-error" role="alert" className="text-xs text-error mt-1.5">
                      {promoError}
                    </p>
                  )}
                </>
              )}
            </div>
            )}

            {/* Price breakdown */}
            <div className="mt-4 space-y-1 tabular-nums">
              <div className="flex justify-between py-1.5 text-sm text-muted">
                <span>Subtotal</span>
                <span>{formatSgd(price)}</span>
              </div>
              {promoApplied && discount > 0 && (
                <div className="flex justify-between py-1.5 text-sm text-accent-deep">
                  <span>Promo ({promoApplied.code})</span>
                  <span>−{formatSgd(discount)}</span>
                </div>
              )}
              {addOnCents > 0 && (
                <div className="flex justify-between gap-3 py-1.5 text-sm text-muted">
                  <span>Cross-Location Add-On</span>
                  <span>{formatSgd(addOnCents / 100)}</span>
                </div>
              )}
              <div className="flex items-baseline justify-between text-lg font-extrabold text-ink mt-2 pt-3 border-t border-ink/10">
                <span>Total</span>
                <span>{formatSgd(grandTotal)}</span>
              </div>
              {payingNow != null && (
                <div className="flex justify-between py-1.5 text-sm text-muted">
                  <span>Paying now</span>
                  <span>{formatSgd(payingNow)}</span>
                </div>
              )}
            </div>

            {/* Card, PayNow or both, as the studio takes. */}
            {grandTotal > 0 && (
              <PaymentWayPicker
                ways={paymentWays}
                value={way}
                onChange={setPickedWay}
                cardOnly={splitting}
                className="mt-4"
              />
            )}

            {/* Part Payment — under the total, because it is a decision
                about how to pay a price the member has already read. Nothing
                renders where the studio has not turned it on, and a free
                purchase has nothing to split. By card only, so it goes while
                PayNow is chosen. */}
            {grandTotal > 0 && !isCorporate && way === "card" && partPayment.couldntCheck && (
              <PartPaymentUnchecked onRetry={partPayment.retry} className="mt-4 mb-1" />
            )}
            {grandTotal > 0 && !isCorporate && way === "card" && (
              <PartPaymentBlock
                enabled={partPayment.enabled}
                checked={partChecked}
                onCheckedChange={next => {
                  setPartChecked(next);
                  // Pre-filled with the full price and edited downward, so the
                  // safe amount is the one already in the box.
                  if (next) setPartAmount(grandTotal.toFixed(2));
                }}
                amount={partAmount}
                onAmountChange={setPartAmount}
                totalSgd={grandTotal}
                floorSgd={partPayment.floorSgd}
                isWorkshop={mode === "workshop"}
              />
            )}
          </div>

          {checkoutError && (
            <div role="alert" className="flex items-start gap-3 rounded-xl border border-error/30 bg-error/10 px-4 py-3 text-sm text-error">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{checkoutError}</span>
            </div>
          )}

          {/* The choice restated, so the member passes it twice before paying. */}
          {chosenLocation && (
            <p className="text-sm text-ink text-center">
              Your home studio is{" "}
              <span className="font-medium">{chosenLocation.name}</span>
              {pkg?._kind === "class" && pkg.duration_months != null
                ? // A plan bought beside a live one waits Dormant until a booking
                  // picks it, so "the next N months" would name a stretch of
                  // time that hasn't started.
                  unlimitedLocation
                  ? ` for the ${formatDurationMonths(pkg.duration_months)} of this plan.`
                  : ` for the next ${formatDurationMonths(pkg.duration_months)}.`
                : "."}
            </p>
          )}

          {/* The same restatement for a binding: the member reads the name once
              in the picker and once more on the way to paying. */}
          {pickedInstructor && (
            <p className="text-sm text-ink text-center">
              Your sessions will be with{" "}
              <span className="font-medium">{pickedInstructor.name}</span>.
            </p>
          )}

          {blockedByPayments(onlinePayments, grandTotal) ? (
            <p className="text-sm text-muted text-center">{NO_ONLINE_PAYMENTS}</p>
          ) : (
            <PayButton
              onClick={() => handleProceed(payingNow, way)}
              busy={redirecting}
              // Not while a code is being checked: it would be charged without it.
              disabled={needsHomeStudio || needsInstructor || needsBillTo || partBlocked || promoLoading}
              label={
                needsHomeStudio
                  ? "Choose your home studio to continue"
                  : needsInstructor
                    ? noneOffered
                      ? NO_INSTRUCTOR_OFFERED.label
                      : "Choose your instructor to continue"
                    : needsBillTo
                      ? billToPayLabel(billToStatus, false)!
                      : partBlocked
                      ? "Enter an amount to pay now"
                      : promoLoading
                      ? "Checking your promo code…"
                      : // A discount that clears the total skips Stripe entirely, so the
                        // button names the confirmation rather than a charge of nothing.
                        totalCents === 0
                        ? "Confirm your free purchase"
                        : // The button names the charge, never the price, so a part
                          // payment cannot be mistaken for settling the whole thing.
                          `Pay ${formatSgd(payingNow ?? grandTotal)}${way === "paynow" ? " by PayNow" : ""}`
              }
            />
          )}

          {totalCents > 0 && onlinePayments !== false && way === "card" && <StripeFootnote />}
        </div>
      </CheckoutFrame>
    </div>
  );
}

export default function CheckoutPage() {
  return (
    <Suspense fallback={<ContentLoading label="Loading checkout" />}>
      <CheckoutContent />
    </Suspense>
  );
}
