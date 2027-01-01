"use client";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CalendarDays, Loader2, MapPin, Pencil, Plus } from "lucide-react";
import {
  Button,
  buttonStyles,
  CardGrid,
  EmptyState,
  LoadFailure,
  PageHeader,
  Pagination,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { answeredElsewhere } from "@/lib/failed-read";
import { cn } from "@/lib/utils";
import { PRICING_ANCHOR } from "@/lib/workshop-form";
import {
  editWorkshopHref,
  newWorkshopHref,
  placesText,
  readWorkshopList,
  reductionText,
  tierPrice,
  workshopDates,
  workshopListHref,
  WORKSHOP_VIEWS,
  type PricedTier,
  type PricedWorkshop,
  type WorkshopListState,
  type WorkshopPrices,
  type WorkshopView,
} from "@/lib/workshop-prices";

/**
 * Every workshop the studio has, at every location, with what each tier costs
 * now. A retreat is a workshop here. Each opens in the one workshop editor.
 */
export default function WorkshopsPage() {
  // `useSearchParams` needs a Suspense boundary above it.
  return (
    <Suspense fallback={<Loading />}>
      <WorkshopPriceList />
    </Suspense>
  );
}

function Loading() {
  return (
    <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted">
      <Loader2 className="h-4 w-4 animate-spin" /> Loading…
    </div>
  );
}

function WorkshopPriceList() {
  const router = useRouter();
  const { api } = useWorkspace();
  const searchParams = useSearchParams();
  // Read once: afterwards the list owns its place and writes it back.
  const [state, setState] = useState<WorkshopListState>(() => readWorkshopList(searchParams.toString()));
  const [result, setResult] = useState<{ view: WorkshopView; prices: WorkshopPrices } | null>(null);
  const [failed, setFailed] = useState(false);
  // Bumped by Try again, to ask for the same list again.
  const [attempt, setAttempt] = useState(0);
  const asked = `${JSON.stringify(state)}#${attempt}`;
  const [answered, setAnswered] = useState<string | null>(null);
  const loading = answered !== asked;

  const update = useCallback((patch: Partial<WorkshopListState>) => {
    setState((s) => ({ ...s, ...patch, page: patch.page ?? 1 }));
  }, []);

  useEffect(() => {
    window.history.replaceState(null, "", workshopListHref(state));
  }, [state]);

  // Only the newest request may paint: a newer one cancels the one before.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    const { view, page, pageSize } = state;
    api.get<WorkshopPrices>("/portal/admin/workshops/price-list", { view, page, page_size: pageSize }).then(
      (prices) => {
        if (cancelled) return;
        setResult({ view, prices });
        setFailed(false);
        setAnswered(asked);
      },
      (err) => {
        if (cancelled || answeredElsewhere(err)) return;
        setResult(null);
        setFailed(true);
        setAnswered(asked);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, state, asked]);

  const create = () => router.push(newWorkshopHref(state));
  const counts = result?.prices.counts;
  // A tab just picked shows its own workshops or none, never the last tab's.
  const shown = result?.view === state.view ? result.prices : null;

  return (
    <div>
      <PageHeader
        title="Workshops & Retreats"
        actions={
          <Button onClick={create}>
            <Plus className="h-4 w-4" /> New workshop
          </Button>
        }
      />

      <Tabs value={state.view} onValueChange={(v) => update({ view: v as WorkshopView })} className="mb-6">
        <TabsList>
          {WORKSHOP_VIEWS.map((v) => (
            <TabsTrigger key={v.value} value={v.value}>
              {v.label}
              {counts && ` (${counts[v.value]})`}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {failed && !loading ? (
        <LoadFailure
          what="the workshops"
          onRetry={() => setAttempt((n) => n + 1)}
          className="rounded-xl border border-border bg-card"
        />
      ) : !shown ? (
        <Loading />
      ) : shown.total === 0 ? (
        <EmptyState
          icon={CalendarDays}
          title={WORKSHOP_VIEWS.find((v) => v.value === state.view)!.empty}
          cta={
            state.view === "upcoming" ? (
              <Button onClick={create}>
                <Plus className="h-4 w-4" /> New workshop
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className={cn("transition-opacity", loading && "opacity-60")}>
          {shown.workshops.length === 0 && <EmptyState title="Nothing on this page" />}
          <CardGrid>
            {shown.workshops.map((w) => (
              <WorkshopCard key={w.id} workshop={w} list={state} />
            ))}
          </CardGrid>
          <Pagination
            page={state.page}
            pageSize={state.pageSize}
            total={shown.total}
            loading={loading}
            noun="workshops"
            onPageChange={(page) => update({ page })}
            onPageSizeChange={(pageSize) => update({ pageSize })}
            className="mt-3 rounded-xl border border-border bg-card shadow-soft"
          />
        </div>
      )}
    </div>
  );
}

function WorkshopCard({ workshop, list }: { workshop: PricedWorkshop; list: WorkshopListState }) {
  const timezone = useStudioZone();
  const onSale = list.view === "upcoming";
  const href = editWorkshopHref(workshop.id, list);
  return (
    <div
      // A column, so the buttons of a row of cards line up along the bottom.
      className={cn(
        "flex flex-col rounded-xl border border-border bg-card p-4 shadow-soft transition sm:p-5",
        onSale ? "hover:border-accent/40" : "opacity-90",
      )}
    >
      <h2 className="break-words text-base font-semibold text-ink">
        <Link
          href={href}
          className="tap-area rounded-md hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {workshop.name}
        </Link>
      </h2>
      <p className="mt-1 flex items-start gap-1.5 text-xs text-muted">
        <CalendarDays className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
        {workshopDates(timezone, workshop)}
      </p>
      <p className="mt-1 flex items-start gap-1.5 text-xs text-muted">
        <MapPin className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 break-words">{workshop.location_name}</span>
      </p>
      {workshop.tiers.length === 0 ? (
        <p className="my-3 text-sm text-muted">No tiers yet</p>
      ) : (
        <ul className="my-3 divide-y divide-border border-y border-border">
          {workshop.tiers.map((t) => (
            <TierRow key={t.id} tier={t} onSale={onSale} />
          ))}
        </ul>
      )}
      <div className="mt-auto flex flex-wrap justify-end gap-1">
        {onSale ? (
          <Link href={`${href}#${PRICING_ANCHOR}`} className={buttonStyles({ variant: "ghost", size: "sm" })}>
            <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit prices
          </Link>
        ) : (
          <Link href={href} className={buttonStyles({ variant: "ghost", size: "sm" })}>
            Open
          </Link>
        )}
      </div>
    </div>
  );
}

/** One tier. What is over or cancelled is not on sale, so it reads its regular price alone. */
function TierRow({ tier, onSale }: { tier: PricedTier; onSale: boolean }) {
  const timezone = useStudioZone();
  const reduction = onSale ? tier.reduction : null;
  const places = onSale ? tier.places_left : null;
  return (
    <li className="flex items-start justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p className="break-words text-sm text-ink">{tier.name}</p>
        {places !== null && (
          <p className={cn("text-xs", places === 0 ? "font-medium text-error" : "text-muted")}>{placesText(places)}</p>
        )}
      </div>
      <div className="shrink-0 text-right">
        <p className="text-sm font-semibold tabular-nums text-ink">
          {reduction && (
            <s className="mr-1.5 font-normal text-muted">
              <span className="sr-only">Regular price </span>
              {tierPrice(tier.regular_price_sgd)}
            </s>
          )}
          {tierPrice(reduction ? tier.price_sgd : tier.regular_price_sgd)}
        </p>
        {reduction && <p className="text-xs text-muted">{reductionText(timezone, reduction)}</p>}
      </div>
    </li>
  );
}
