"use client";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  Facts,
  FormSection,
  LoadFailure,
  NARROW,
  Notice,
  PageHeader,
  Pagination,
  PRESSED,
  RowLink,
  Section,
  Switch,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  UnderlineTabs,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useAttention } from "@/components/attention/attention-provider";
import { ClassPassBookings } from "@/components/classpass/bookings-list";
import { CLASSPASS_COLUMNS, ClassCells, ClassHeads } from "@/components/classpass/class-columns";
import { ClassPassLocationMappings } from "@/components/classpass/location-mappings";
import { ClassPassReview } from "@/components/classpass/review-list";
import { ClassPassSetupGuide } from "@/components/classpass/setup-guide";
import { ApiError, type Api } from "@/lib/api";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useFullLocations, useWorkspace } from "@/lib/workspace-context";
import { formatDateTime, formatShortDateTime } from "@/lib/formatters";
import { reviewParam, withoutParams } from "@/lib/attention";
import { listClassPassBookings, newBookingIds } from "@/lib/classpass-bookings";
import { listClassPassReview, type ClassPassReviewItem } from "@/lib/classpass-review";
import {
  differencesAt,
  getClassPass,
  outcomeRows,
  regenerateClassPassAddress,
  ROSTER_DIFFERENCE_LABELS,
  setClassPassEnabled,
  SETUP_POLL_MS,
  setupGuide,
  type ClassPassRosterDifference,
  type ClassPassSettings,
  type ClassPassStatus,
} from "@/lib/classpass";
import type { ConfirmQuestion } from "@/lib/confirm-store";
import { useBusy } from "@/lib/use-busy";
import { cn } from "@/lib/utils";

type Tab = "bookings" | "setup";

/** The tab the address names (`?tab=`), or the Bookings tab for a bell link to a review item. */
function tabFromSearch(search: string): Tab | null {
  if (reviewParam(search)) return "bookings";
  const tab = new URLSearchParams(search).get("tab");
  return tab === "bookings" || tab === "setup" ? tab : null;
}

// `useSearchParams` (the bell's `?review=` link) needs a Suspense boundary.
export default function ClassPassPage() {
  return (
    <Suspense fallback={null}>
      <ClassPassView />
    </Suspense>
  );
}

/**
 * ClassPass: the bookings ClassPass members make, imported from the emails the
 * studio forwards to its ClassPass address. Two tabs: Bookings, what needs a
 * person (review items, new bookings, roster differences), and Setup
 * (the guide, the import switch, the address, location names, what arrived).
 * Setup opens first until the guide is complete, Bookings after.
 * Bookings follows the workspace switcher; Setup is the whole studio's.
 * Admins only; the backend refuses instructors.
 */
function ClassPassView() {
  const { api, locations, accessibleLocations, activeLocation, loading: workspaceLoading } = useWorkspace();
  // A booking or a mapping may be at a location since archived, which has a name too.
  useFullLocations();
  const locationId = activeLocation?.id;
  const search = `?${useSearchParams().toString()}`;
  const [status, setStatus] = useState<ClassPassStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, run] = useBusy();
  // Null until the address, a press or the setup guide says which.
  const [tab, setTab] = useState<Tab | null>(() => tabFromSearch(search));
  // A tab is read when it is first looked at, then kept: what was typed or picked on it is still there.
  const [visited, setVisited] = useState({ bookings: false, setup: false });
  if (tab && status && !visited[tab]) setVisited({ ...visited, [tab]: true });

  // Each answer is held with the location it was read for: after a switch, the
  // one just left must not be drawn or counted as the one now in front.
  const [review, setReview] = useState<{ at: string | undefined; items: ClassPassReviewItem[] | null } | null>(null);
  const items = review?.at === locationId ? (review?.items ?? null) : null;
  const reviewFailed = review !== null && review.at === locationId && review.items === null;
  const [reviewVersion, setReviewVersion] = useState(0);
  const [mappingsRevision, setMappingsRevision] = useState(0);
  const [bookingsRevision, setBookingsRevision] = useState(0);
  // New ClassPass bookings, as the bookings list last read them; null before it has.
  const [counted, setCounted] = useState<{ at: string | undefined; n: number } | null>(null);
  const newCount = counted?.at === locationId ? (counted?.n ?? null) : null;
  const onNewCount = useCallback((n: number) => setCounted({ at: locationId, n }), [locationId]);
  const attention = useAttention();
  // The item the last bell link (`?review=<id>`) named. Kept once the param is
  // dropped, and read again whenever a link brings one, also while already here.
  const linked = reviewParam(search);
  const [seenLink, setSeenLink] = useState(linked);
  const [wanted, setWanted] = useState(linked);
  // Counts the links followed, so the same one followed again is news to the list.
  const [linkNo, setLinkNo] = useState(0);
  if (seenLink !== linked) {
    setSeenLink(linked);
    if (linked) {
      setWanted(linked);
      setLinkNo(linkNo + 1);
      setTab("bookings");
      // The item may have arrived since the list was read.
      setReviewVersion(reviewVersion + 1);
    }
  }
  const focusId = wanted && items?.some((i) => i.id === wanted) ? wanted : null;

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    getClassPass(api).then(
      (view) => {
        if (cancelled) return;
        setStatus(view);
        // Chosen once, on opening: the last step ticking must not pull the page off Setup.
        setTab((was) => was ?? (setupGuide(view.setup).complete ? "bookings" : "setup"));
        setFailed(false);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, attempt]);

  useEffect(() => {
    if (!api || workspaceLoading) return;
    let cancelled = false;
    listClassPassReview(api, locationId).then(
      (rows) => {
        if (!cancelled) setReview({ at: locationId, items: rows });
      },
      () => {
        // A failed re-read keeps the items already shown.
        if (!cancelled) setReview((was) => (was?.at === locationId && was?.items ? was : { at: locationId, items: null }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, workspaceLoading, locationId, reviewVersion]);

  // Drop `?review=` once the list has loaded, so following the same bell link again opens it again.
  // Not before the shell has switched to the link's `?location=` and dropped that
  // (`LocationParamSync`): it rewrites the address it read, `?review=` included.
  const settled = items !== null && !new URLSearchParams(search).has("location");
  useEffect(() => {
    if (!linked || !settled) return;
    // `null`, not the current state: with that, Next leaves its own search params as they were.
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${withoutParams(window.location.search, ["review"])}${window.location.hash}`,
    );
  }, [linked, settled]);

  // Until Bookings has been looked at, its New ones are counted here for its tab.
  const countHere = status !== null && !visited.bookings;
  useEffect(() => {
    if (!api || workspaceLoading || !countHere) return;
    let cancelled = false;
    listClassPassBookings(api, "upcoming", locationId).then(
      (rows) => {
        if (!cancelled) onNewCount(newBookingIds(rows).length);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, workspaceLoading, countHere, locationId, bookingsRevision, onNewCount]);

  const refreshStatus = useCallback(() => {
    if (api) void getClassPass(api).then(setStatus, () => undefined);
  }, [api]);
  const reloadReview = useCallback(() => setReviewVersion((n) => n + 1), []);

  // While a setup step is still to be done, ask for news every few seconds so its tick appears by itself;
  // new mail may have changed the review list, so it is read again too.
  const polling = status ? setupGuide(status.setup).poll : false;
  const lastReceived = useRef<string | null>(null);
  const statusReceived = status?.last_received_at ?? null;
  useEffect(() => {
    lastReceived.current = statusReceived;
  }, [statusReceived]);
  useEffect(() => {
    if (!api || !polling) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      getClassPass(api).then(
        (view) => {
          if (view.last_received_at !== lastReceived.current) reloadReview();
          setStatus(view);
        },
        () => undefined,
      );
    }, SETUP_POLL_MS);
    return () => clearInterval(timer);
  }, [api, polling, reloadReview]);

  const act = (work: () => Promise<ClassPassSettings>, done: string, question?: ConfirmQuestion) =>
    run(async () => {
      try {
        const settings = await work();
        // A change answers without the roster check, which it doesn't change: keep the one read.
        setStatus((was) => (was ? { ...was, ...settings } : was));
        toast.success(done);
      } catch (err) {
        toast.error(err instanceof ApiError ? `That didn’t work (HTTP ${err.status}).` : "That didn’t work.");
      }
    }, question);

  const copy = useCallback(async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(done);
    } catch {
      toast.error("Couldn’t copy. Select the text and copy it instead.");
    }
  }, []);

  function choose(next: Tab) {
    setTab(next);
    // Each tab is as fresh as if it had just been opened.
    if (next === "bookings") setBookingsRevision((n) => n + 1);
    else setMappingsRevision((n) => n + 1);
    const params = new URLSearchParams(withoutParams(window.location.search, ["tab"]));
    params.set("tab", next);
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  }

  // A mapping re-runs the review items from its location, and mapping from an item adds a mapping:
  // either change refreshes the other, and the status.
  const afterReviewChange = () => {
    reloadReview();
    setMappingsRevision((n) => n + 1);
    setBookingsRevision((n) => n + 1);
    refreshStatus();
    attention.refresh();
  };

  const differences = status
    ? differencesAt(
        status.roster_check.differences,
        locationId,
        accessibleLocations.map((l) => l.id),
      )
    : null;
  // Left out until all of it is known: a part would read as the whole.
  const toDo = items && differences && newCount !== null ? items.length + differences.length + newCount : 0;
  const guide = status && setupGuide(status.setup);
  const front: Tab | "" = tab ?? (failed ? "bookings" : "");

  return (
    <div>
      <PageHeader
        title="ClassPass"
        // The line is held while it loads, so the tabs under it don't move.
        facts={
          status && guide
            ? [
                status.enabled ? "Import on" : "Import off",
                !guide.complete && `setup ${guide.steps.filter((s) => s.done).length} of ${guide.steps.length} done`,
              ]
                .filter(Boolean)
                .join(", ")
            : "\u00a0"
        }
        overTabs
      />
      <UnderlineTabs<Tab | "">
        id="classpass"
        label="ClassPass"
        value={front}
        onChange={(next) => next && choose(next)}
        onPage
        tabs={[
          { value: "bookings", label: "Bookings", count: toDo || undefined },
          { value: "setup", label: "Setup" },
        ]}
      />

      {!status || !api ? (
        <div {...(front && tabPanelProps("classpass", front))} className="pt-4 md:pt-5">
          {failed ? (
            <TableCard>
              <LoadFailure what="ClassPass" onRetry={() => setAttempt((n) => n + 1)} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading ClassPass" />
          )}
        </div>
      ) : (
        <>
          <div {...tabPanelProps("classpass", "bookings")} hidden={tab !== "bookings"} className="pt-4 md:pt-5">
            {visited.bookings && (
              // Keyed on the location, so a switch starts each list at its first page.
              <div key={locationId ?? "all"} className="space-y-part md:space-y-8">
                <ClassPassReview
                  api={api}
                  items={items}
                  loadError={reviewFailed}
                  locationId={locationId}
                  locations={locations}
                  focusId={focusId}
                  linkNo={linkNo}
                  onReload={reloadReview}
                  onChanged={afterReviewChange}
                />
                <ClassPassBookings
                  api={api}
                  locationId={locationId}
                  revision={bookingsRevision}
                  onNewCount={onNewCount}
                  onConfirmed={attention.refresh}
                  onRemoved={() => {
                    refreshStatus();
                    attention.refresh();
                  }}
                />
                <RosterCheck
                  differences={differences ?? []}
                  locations={locations}
                  unchecked={status.roster_check.unchecked}
                />
              </div>
            )}
          </div>
          <div {...tabPanelProps("classpass", "setup")} hidden={tab !== "setup"} className="pt-4 md:pt-5">
            {visited.setup && (
              <div className="space-y-part md:space-y-5">
                <ClassPassSetupGuide
                  api={api}
                  status={status}
                  locations={locations}
                  busy={busy}
                  onEnable={() => void act(() => setClassPassEnabled(api, true), "ClassPass import turned on.")}
                  onCopy={copy}
                  onMapped={afterReviewChange}
                  reviewRevision={reviewVersion}
                />
                <ImportSettings api={api} status={status} busy={busy} act={act} copy={copy} />
                <EmailActivity status={status} />
                <div id="classpass-locations" className="scroll-mt-20 pt-3">
                  <ClassPassLocationMappings
                    api={api}
                    locations={locations}
                    revision={mappingsRevision}
                    onChanged={() => {
                      reloadReview();
                      refreshStatus();
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Where the other tables have Status and actions: this one has no actions, so the difference has both. */
const DIFFERENCE = "@[640px]:col-span-2";

/** ClassPass's Daily Roster from the last week against the ClassPass bookings on the rosters. Changes nothing. */
function RosterCheck({
  differences,
  locations,
  unchecked,
}: {
  /** The active location's. */
  differences: ClassPassRosterDifference[];
  locations: { id: string; name: string }[];
  /** Rosters no location could be worked out for, so at every location. */
  unchecked: ClassPassStatus["roster_check"]["unchecked"];
}) {
  const timezone = useStudioZone();
  const { visible, pagination } = usePaged(differences);
  return (
    <Section
      title="Roster check"
      aside={
        differences.length > 0 && (
          <span className="text-sm tabular-nums text-muted">
            {differences.length === 1 ? "1 difference" : `${differences.length} differences`}
          </span>
        )
      }
    >
      {unchecked.length > 0 && (
        <Notice tone="amber" role="status" className="mb-4">
          {unchecked.length === 1 ? "1 roster" : `${unchecked.length} rosters`} couldn’t be checked because the
          location isn’t mapped: {[...new Set(unchecked.map((u) => u.location_name ?? "no location named"))].join(", ")}.
        </Notice>
      )}
      {differences.length === 0 ? (
        <p className="-mt-2 text-sm text-muted">Your rosters match ClassPass’s Daily Rosters from the last week.</p>
      ) : (
        <>
          <p className="-mt-2 mb-3 text-sm text-muted">
            Where ClassPass’s Daily Roster and your roster disagree. Book or cancel by hand where needed.
          </p>
          <TableCard>
            <DataTable label="Roster check">
              <TableHead columns={CLASSPASS_COLUMNS}>
                <ColumnHead>Customer</ColumnHead>
                <ClassHeads />
                <ColumnHead className={DIFFERENCE}>Difference</ColumnHead>
              </TableHead>
              {visible.map((d) => {
                const when = formatShortDateTime(timezone, d.starts_at);
                const where = locations.find((l) => l.id === d.location_id)?.name;
                const unmatched = d.class_id ? null : "No matching class";
                return (
                  <TableRow
                    key={`${d.difference}-${d.class_id ?? d.class_name}-${d.starts_at}-${d.member_name}-${d.booking_id ?? ""}`}
                    columns={CLASSPASS_COLUMNS}
                    className={d.class_id ? PRESSED : undefined}
                  >
                    <Cell className="col-span-full font-semibold @[640px]:col-span-1">
                      {d.class_id ? (
                        <RowLink href={`/admin/schedule/class/${d.class_id}`}>{d.member_name}</RowLink>
                      ) : (
                        d.member_name
                      )}
                      <div className={`${NARROW} text-xs font-normal text-muted`}>
                        <p>{[d.class_name, when, where].filter(Boolean).join(", ")}</p>
                        {unmatched && <p>{unmatched}</p>}
                        <p className="mt-0.5 text-sm text-ink">{ROSTER_DIFFERENCE_LABELS[d.difference]}</p>
                      </div>
                    </Cell>
                    <ClassCells name={d.class_name} when={when} where={where} note={unmatched} />
                    <Cell className={cn(WIDE, DIFFERENCE)}>{ROSTER_DIFFERENCE_LABELS[d.difference]}</Cell>
                  </TableRow>
                );
              })}
            </DataTable>
            <Pagination {...pagination} noun="roster differences" />
          </TableCard>
        </>
      )}
    </Section>
  );
}

/** The import switch and the studio's private ClassPass address. */
function ImportSettings({
  api,
  status,
  busy,
  act,
  copy,
}: {
  api: Api;
  status: ClassPassStatus;
  busy: boolean;
  act: (work: () => Promise<ClassPassSettings>, done: string, question?: ConfirmQuestion) => Promise<void>;
  copy: (text: string, done: string) => Promise<void>;
}) {
  const replaceAddress = () =>
    act(() => regenerateClassPassAddress(api), "New ClassPass address made.", {
      title: "Replace your ClassPass address?",
      body: "The current one stops working at once, and Gmail must forward to the new one.",
      action: "Replace address",
    });
  return (
    <>
      <FormSection
        title="Import ClassPass bookings"
        aside={
          <Switch
            checked={status.enabled}
            aria-label="Import ClassPass bookings"
            disabled={busy}
            onChange={(on) =>
              void act(
                () => setClassPassEnabled(api, on),
                on ? "ClassPass import turned on." : "ClassPass import turned off.",
              )
            }
          />
        }
      >
        <p className="text-sm text-muted">
          {status.enabled
            ? "On. New ClassPass bookings go straight onto your rosters."
            : "Off. Bookings that arrive are held for review."}
        </p>
      </FormSection>

      <FormSection title="Your ClassPass address">
        <p className="text-sm text-muted">Private to your studio. Use it only in your Gmail forwarding.</p>
        {status.address ? (
          <code className="block w-fit max-w-full break-all rounded-md border border-border bg-paper px-3 py-2 text-sm text-ink">
            {status.address}
          </code>
        ) : (
          <p className="text-sm text-muted">Your address isn’t ready yet. Check back shortly.</p>
        )}
        <div className="flex flex-wrap gap-2">
          {status.address && (
            <Button variant="secondary" onClick={() => void copy(status.address!, "Address copied.")}>
              Copy address
            </Button>
          )}
          <Button variant="secondary" disabled={busy} onClick={() => void replaceAddress()}>
            Replace address
          </Button>
        </div>
      </FormSection>
    </>
  );
}

/** What has reached the ClassPass address: one line, then a count per outcome that has any. */
function EmailActivity({ status }: { status: ClassPassStatus }) {
  const timezone = useStudioZone();
  const { rows, total } = outcomeRows(status.counts);
  const some = rows.filter((r) => r.count > 0);
  return (
    <FormSection title="Emails received">
      <p className="text-sm text-muted">
        {status.last_received_at
          ? `${total} in all. Last one ${formatDateTime(timezone, status.last_received_at)}.`
          : "None yet."}
      </p>
      {some.length > 0 && <Facts items={some.map((row) => [row.label, row.count] as const)} />}
    </FormSection>
  );
}
