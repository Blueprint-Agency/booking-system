"use client";
import { Suspense, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  ActionsHead,
  buttonStyles,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  LoadFailure,
  PageHeader,
  Pagination,
  PRESSED,
  RowActions,
  RowLink,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  UnderlineTabs,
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
  workshopListHref,
  workshopWhen,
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
    <Suspense fallback={<ContentLoading label="Loading the workshops" />}>
      <WorkshopPriceList />
    </Suspense>
  );
}

function WorkshopPriceList() {
  const { api } = useWorkspace();
  // The address holds the list's place, so Back and a link followed here are heard too.
  const search = useSearchParams().toString();
  const state = useMemo(() => readWorkshopList(search), [search]);
  const [result, setResult] = useState<{ view: WorkshopView; prices: WorkshopPrices } | null>(null);
  const [failed, setFailed] = useState(false);
  // Bumped by Try again, to ask for the same list again.
  const [attempt, setAttempt] = useState(0);
  const asked = `${JSON.stringify(state)}#${attempt}`;
  const [answered, setAnswered] = useState<string | null>(null);
  const loading = answered !== asked;

  const update = (patch: Partial<WorkshopListState>) =>
    window.history.replaceState(null, "", workshopListHref({ ...state, ...patch, page: patch.page ?? 1 }));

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

  const counts = result?.prices.counts;
  // A tab just picked shows its own workshops or none, never the last tab's.
  const shown = result?.view === state.view ? result.prices : null;

  return (
    <div>
      <PageHeader
        title="Workshops & retreats"
        actions={
          <Link href={newWorkshopHref(state)} className={buttonStyles()}>
            Add workshop
          </Link>
        }
        overTabs
      />

      <UnderlineTabs
        id="workshops"
        label="Workshops"
        value={state.view}
        onChange={(view) => update({ view })}
        onPage
        tabs={WORKSHOP_VIEWS.map((v) => ({ value: v.value, label: v.label, count: counts?.[v.value] }))}
      />

      <div {...tabPanelProps("workshops", state.view)} className="pt-4 md:pt-5">
        {failed && !loading ? (
          <TableCard>
            <LoadFailure what="the workshops" onRetry={() => setAttempt((n) => n + 1)} />
          </TableCard>
        ) : !shown ? (
          <ContentLoading label="Loading the workshops" />
        ) : shown.total === 0 ? (
          <EmptyState title={WORKSHOP_VIEWS.find((v) => v.value === state.view)!.empty} />
        ) : (
          <div className={cn("transition-opacity", loading && "opacity-60")}>
            <TableCard>
              {shown.workshops.length === 0 ? (
                <EmptyState bare title="Nothing on this page." />
              ) : (
                <WorkshopTable workshops={shown.workshops} list={state} />
              )}
              <Pagination
                page={state.page}
                pageSize={state.pageSize}
                total={shown.total}
                loading={loading}
                noun="workshops"
                onPageChange={(page) => update({ page })}
                onPageSizeChange={(pageSize) => update({ pageSize })}
              />
            </TableCard>
          </div>
        )}
      </div>
    </div>
  );
}

// Until there is room for them, when and where stand under the name.
const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] @[900px]:grid-cols-[minmax(0,1fr)_10rem_8rem_minmax(0,1.3fr)]";
const WITH_ACTIONS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_6.5rem] @[900px]:grid-cols-[minmax(0,1fr)_10rem_8rem_minmax(0,1.3fr)_6.5rem]";

function WorkshopTable({ workshops, list }: { workshops: PricedWorkshop[]; list: WorkshopListState }) {
  const timezone = useStudioZone();
  const onSale = list.view === "upcoming";
  const columns = onSale ? WITH_ACTIONS : COLUMNS;
  return (
    <DataTable label="Workshops">
      <TableHead columns={columns}>
        <ColumnHead>Workshop</ColumnHead>
        <ColumnHead className="hidden @[900px]:flex">When</ColumnHead>
        <ColumnHead className="hidden @[900px]:flex">Where</ColumnHead>
        <ColumnHead>Prices</ColumnHead>
        {onSale && <ActionsHead />}
      </TableHead>
      {workshops.map((w) => {
        const href = editWorkshopHref(w.id, list);
        const when = workshopWhen(timezone, w);
        return (
          <TableRow key={w.id} columns={columns} className={PRESSED}>
            <Cell className="col-span-full @[640px]:col-span-1">
              <RowLink href={href}>{w.name}</RowLink>
              <div className="text-xs text-muted @[900px]:hidden">
                <p>{[when.days, when.detail].filter(Boolean).join(", ")}</p>
                <p>{w.location_name}</p>
              </div>
            </Cell>
            <Cell className="hidden @[900px]:block">
              {when.days}
              {when.detail && <p className="text-xs text-muted">{when.detail}</p>}
            </Cell>
            <Cell className="hidden @[900px]:block">{w.location_name}</Cell>
            <Cell className="col-span-full mt-2 @[640px]:col-span-1 @[640px]:mt-0">
              {w.tiers.length === 0 ? (
                <p className="text-muted">No tiers yet</p>
              ) : (
                <ul className="space-y-2">
                  {w.tiers.map((t) => (
                    <TierLine key={t.id} tier={t} onSale={onSale} />
                  ))}
                </ul>
              )}
            </Cell>
            {onSale && (
              <RowActions>
                <Link
                  href={`${href}#${PRICING_ANCHOR}`}
                  aria-label={`Edit prices of ${w.name}`}
                  className={cn(buttonStyles({ variant: "ghost", size: "sm" }), "text-accent")}
                >
                  Edit prices
                </Link>
              </RowActions>
            )}
          </TableRow>
        );
      })}
    </DataTable>
  );
}

/** One tier. What is over or cancelled is not on sale, so it reads its regular price alone. */
function TierLine({ tier, onSale }: { tier: PricedTier; onSale: boolean }) {
  const timezone = useStudioZone();
  const reduction = onSale ? tier.reduction : null;
  const places = onSale ? tier.places_left : null;
  return (
    <li className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="break-words">{tier.name}</p>
        {places !== null && (
          <p className={cn("text-xs", places === 0 ? "text-error" : "text-muted")}>{placesText(places)}</p>
        )}
      </div>
      <div className="max-w-[60%] shrink-0 text-right">
        <p className="font-semibold tabular-nums">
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
