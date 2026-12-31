"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowRight, Plus, Ticket } from "lucide-react";
import { cn, formatSgd } from "@/lib/utils";
import { formatFullDate } from "@/lib/studio-time";
import { useStudioZone } from "@/components/brand/brand-provider";
import { endedBecause } from "@/lib/ended-package";
import { ALL_LOCATIONS } from "@/lib/package-coverage";
import { useLocations } from "@/lib/classes";
import { AccountPageHeader } from "@/components/account/account-page-header";
import { SegmentedTabs } from "@/components/account/segmented-tabs";
import { StickyFilters } from "@/components/ui/sticky-filters";
import { OpenPurchases } from "@/components/account/open-purchases";
import { PaynowPayments } from "@/components/account/paynow-payments";
import { CreditHistoryDisclosure } from "@/components/account/credit-history";
import { ContentLoading } from "@/components/ui/content-loading";
import { EmptyState } from "@/components/ui/empty-state";
import { BTN_PRIMARY, CARD } from "@/components/ui/styles";
import { useClientPackages, type LivePackage } from "@/lib/use-client-packages";
import { usePartPaymentOptions, useOpenPurchases } from "@/lib/open-purchases";

type Filter = "current" | "active" | "dormant" | "ended";

const FILTERS: { value: Filter; label: string }[] = [
  { value: "current", label: "Current" },
  { value: "active", label: "Active" },
  { value: "dormant", label: "Not started" },
  { value: "ended", label: "Ended" },
];

type Held = LivePackage & { ended: boolean };

/**
 * What a Dormant package promises, with the length attached. Every kind
 * waits Dormant until the first booking it pays for; a PT package starts when
 * the studio schedules the first session it pays for, not when the member
 * asks for one (be/docs/adr/0011).
 */
function dormantLine(pkg: LivePackage): string {
  const start =
    pkg.kind === "pt"
      ? "Starts when the studio schedules your first session with it"
      : "Starts the first time you book with it";
  if (pkg.validityDays == null) return start;
  return `${start} · lasts ${pkg.validityDays} ${pkg.validityDays === 1 ? "day" : "days"} from then`;
}

/**
 * "Your packages": every package the member has bought — running, waiting for
 * its first booking, or ended — each saying which, so a Dormant one is never
 * passed off as active. Current (running and not started) is the default.
 */
export default function YourPackagesPage() {
  const { packages: live, endedPackages, crossLocation, loading } = useClientPackages();
  const { data: locations } = useLocations();
  const { purchases: openPurchases, failed: openPurchasesFailed } = useOpenPurchases();
  const partPayment = usePartPaymentOptions();
  const [filter, setFilter] = useState<Filter>("current");

  const held: Held[] = useMemo(
    () => [
      // Running first, soonest-ending first; then those still waiting to start.
      ...[...live]
        .sort((a, b) => Number(a.dormant) - Number(b.dormant) || (a.expiresAt ?? "").localeCompare(b.expiresAt ?? ""))
        .map((p) => ({ ...p, ended: false })),
      // Ended: the most recently ended first.
      ...[...endedPackages]
        .sort((a, b) => (b.expiresAt ?? b.purchasedAt).localeCompare(a.expiresAt ?? a.purchasedAt))
        .map((p) => ({ ...p, ended: true })),
    ],
    [live, endedPackages],
  );

  const inFilter = (p: Held, f: Filter) =>
    f === "ended" ? p.ended : f === "active" ? !p.ended && !p.dormant : f === "dormant" ? !p.ended && p.dormant : !p.ended;
  const counts = Object.fromEntries(FILTERS.map((f) => [f.value, held.filter((p) => inFilter(p, f.value)).length]));
  const shown = held.filter((p) => inFilter(p, filter));

  return (
    <div>
      <AccountPageHeader
        title="My packages"
        action={
          <Link href="/packages" className={cn(BTN_PRIMARY, "hidden sm:inline-flex min-h-[44px]")}>
            <Plus className="h-4 w-4" aria-hidden />
            Buy a package
          </Link>
        }
      />

      {/* Money paid that has granted nothing yet. */}
      <div className="mb-6 empty:hidden [&>*:first-child]:mt-0">
        <PaynowPayments />
        <OpenPurchases purchases={openPurchases} partPayment={partPayment} failed={openPurchasesFailed} />
      </div>

      <StickyFilters className="mb-4">
        <SegmentedTabs
          label="Package status"
          tabs={FILTERS}
          value={filter}
          onChange={setFilter}
          counts={loading ? undefined : counts}
          centered
          className="mb-0"
        />
      </StickyFilters>

      {loading ? (
        <ContentLoading label="Loading your packages" />
      ) : shown.length === 0 ? (
        <div className={CARD}>
          <EmptyState
            icon={Ticket}
            title={
              filter === "ended"
                ? "No ended packages"
                : filter === "dormant"
                  ? "No packages waiting to start"
                  : "No packages yet"
            }
            description={
              filter === "ended" ? undefined : "A class bundle, Unlimited pass or PT package unlocks booking."
            }
            cta={filter === "ended" ? undefined : { href: "/packages", label: "Browse packages" }}
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {shown.map((p) => (
            <PackageCard
              key={p.id}
              pkg={p}
              // The one Location this plan does not Cover, for the Add-On offer.
              // Presentation only — `covers()` in the backend stays the enforcement.
              otherLocationName={
                p.kind === "pt" ? null : (locations?.find((l) => l.id !== p.location?.id)?.name ?? null)
              }
              rateSgd={crossLocation.rateSgd}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function PackageCard({
  pkg,
  otherLocationName,
  rateSgd,
}: {
  pkg: Held;
  otherLocationName?: string | null;
  rateSgd?: string;
}) {
  const tz = useStudioZone();
  const isUnlimited = pkg.kind === "unlimited";
  const isPt = pkg.kind === "pt";
  const unit = isPt ? "session" : "credit";
  const endedLines = {
    refunded: { label: "Refunded", line: "Refunded by the studio" },
    expired: { label: "Expired", line: `Expired ${pkg.expiresAt ? formatFullDate(tz, pkg.expiresAt) : ""}` },
    used_up: { label: "Used up", line: `Every ${unit} used` },
  };
  const ended = pkg.ended ? endedLines[endedBecause(pkg)] : null;
  const onHold = !ended && !pkg.refundInProgress && pkg.paymentDisputed;
  const status =
    ended?.label ??
    (pkg.refundInProgress ? "Being refunded" : onHold ? "On hold" : pkg.dormant ? "Not started" : "Active");
  const left = pkg.creditsOrSessionsRemaining;
  // A bundle, trial or PT package is good everywhere; a plan names its Home
  // Location, and the other one once its Add-On covers it.
  const covers = !isUnlimited
    ? ALL_LOCATIONS
    : pkg.location && pkg.crossLocationPaidSgd !== null
      ? `${pkg.location.name} and ${otherLocationName ?? "both studios"}`
      : pkg.location?.name;
  // Held back until the rate has loaded, so the card never offers it at S$0,
  // and from a plan being refunded, which an Add-On would end with, or one whose
  // payment is disputed, which may be.
  const offerAddOn =
    !pkg.ended && !pkg.refundInProgress && !pkg.paymentDisputed && otherLocationName && Number(rateSgd) > 0;

  return (
    <div className={cn(CARD, "p-4 sm:p-5", pkg.ended && "bg-card/60 shadow-none")}>
      <div className="flex items-start justify-between gap-3">
        <h2 className={cn("min-w-0 break-words font-semibold leading-snug", pkg.ended ? "text-muted" : "text-ink")}>
          {pkg.name}
        </h2>
        <span
          className={cn(
            "shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold leading-none",
            status === "Active" ? "bg-sage/15 text-sage" : "bg-ink/[0.06] text-muted",
          )}
        >
          {status}
        </span>
      </div>
      {ended ? (
        <p className="mt-2 text-sm text-muted">{ended.line}</p>
      ) : (
        <>
          <p className="mt-3 text-sm text-muted">
            {isUnlimited ? (
              <span className="text-lg font-bold text-ink">Unlimited classes</span>
            ) : (
              <>
                <span className="text-2xl font-extrabold text-ink tabular-nums">{left}</span>{" "}
                {left === 1 ? unit : `${unit}s`} left
              </>
            )}
          </p>
          <div className="mt-2 space-y-1 text-sm text-muted">
            {onHold && <p>Your payment is being disputed</p>}
            {pkg.dormant ? (
              <>
                <p>{dormantLine(pkg)}</p>
                {covers && <p>{covers}</p>}
              </>
            ) : (
              <p>{[`Expires ${formatFullDate(tz, pkg.expiresAt!)}`, covers].filter(Boolean).join(" · ")}</p>
            )}
            {/* Shown only when the backend says it is bound — an open package
                says nothing rather than promising "any instructor". */}
            {pkg.boundInstructor && (
              <p>
                Sessions with <span className="text-ink">{pkg.boundInstructor.name}</span>
              </p>
            )}
          </div>
        </>
      )}
      {isUnlimited && pkg.location && pkg.crossLocationPaidSgd === null && offerAddOn && (
        <Link
          href={`/checkout?add_on=${pkg.id}`}
          className="mt-3 flex min-h-[44px] items-center justify-between gap-2 rounded-xl bg-accent/5 px-3 text-sm font-semibold text-accent-deep hover:bg-accent/10 transition-colors"
        >
          <span className="min-w-0">
            Add {otherLocationName} for {formatSgd(rateSgd!)}/month
          </span>
          <ArrowRight className="h-4 w-4 shrink-0" />
        </Link>
      )}
      {/* An Unlimited Plan has no balance for credits to move through. */}
      {!isUnlimited && <CreditHistoryDisclosure packageId={pkg.id} unit={unit} />}
    </div>
  );
}
