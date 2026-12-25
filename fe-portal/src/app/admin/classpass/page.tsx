"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Copy, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  LoadFailure,
  PageHeader,
  Pagination,
  Tabs,
  TabsList,
  TabsTrigger,
  usePaged,
} from "@/components/ui";
import { useAttention } from "@/components/attention/attention-provider";
import { ClassPassBookings } from "@/components/classpass/bookings-list";
import { ClassPassLocationMappings } from "@/components/classpass/location-mappings";
import { ClassPassReview } from "@/components/classpass/review-list";
import { ClassPassSetupGuide } from "@/components/classpass/setup-guide";
import { ApiError, type Api } from "@/lib/api";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { formatDateTime } from "@/lib/formatters";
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

type Tab = "bookings" | "setup";

/** The tab the address names (`?tab=`), or the Bookings tab for a bell link to a review item. */
function tabFromSearch(search: string): Tab | null {
  if (reviewParam(search)) return "bookings";
  const tab = new URLSearchParams(search).get("tab");
  return tab === "bookings" || tab === "setup" ? tab : null;
}

/** The tab in front: the one chosen, else Setup until the guide is complete and Bookings after. */
const tabShown = (chosen: Tab | null, status: ClassPassStatus): Tab =>
  chosen ?? (setupGuide(status.setup).complete ? "bookings" : "setup");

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
  const locationId = activeLocation?.id;
  const search = `?${useSearchParams().toString()}`;
  const [status, setStatus] = useState<ClassPassStatus | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState<number | null>(null);
  const loading = answered !== attempt;
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab | null>(() => tabFromSearch(search));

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
  const newCount = counted?.at === locationId ? (counted?.n ?? 0) : 0;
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
        setError(false);
        setAnswered(attempt);
      },
      () => {
        if (cancelled) return;
        setError(true);
        setAnswered(attempt);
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

  // On Setup the bookings list isn't drawn, so its New ones are counted here for the Bookings tab.
  const onSetup = status !== null && tabShown(tab, status) === "setup";
  useEffect(() => {
    if (!api || workspaceLoading || !onSetup) return;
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
  }, [api, workspaceLoading, onSetup, locationId, bookingsRevision, onNewCount]);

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

  const act = useCallback(
    async (work: () => Promise<ClassPassSettings>, done: string) => {
      if (!api || busy) return;
      setBusy(true);
      try {
        const settings = await work();
        // A change answers without the roster check, which it doesn't change: keep the one read.
        setStatus((was) => (was ? { ...was, ...settings } : was));
        toast.success(done);
      } catch (err) {
        toast.error(err instanceof ApiError ? `That didn’t work (HTTP ${err.status}).` : "That didn’t work.");
      } finally {
        setBusy(false);
      }
    },
    [api, busy],
  );

  const copy = useCallback(async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(done);
    } catch {
      toast.error("Couldn’t copy. Select the text and copy it instead.");
    }
  }, []);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading ClassPass…
      </div>
    );
  }

  if (error || !status || !api) {
    return (
      <LoadFailure
        what="ClassPass"
        onRetry={() => setAttempt((n) => n + 1)}
        className="mx-auto max-w-3xl rounded-xl border border-border bg-card"
      />
    );
  }

  const guide = setupGuide(status.setup);
  const shown = tabShown(tab, status);
  const differences = differencesAt(
    status.roster_check.differences,
    locationId,
    accessibleLocations.map((l) => l.id),
  );
  const toDo = (items?.length ?? 0) + differences.length + newCount;
  const doneSteps = guide.steps.filter((s) => s.done).length;

  function choose(next: string) {
    const t = next as Tab;
    setTab(t);
    const params = new URLSearchParams(withoutParams(window.location.search, ["tab"]));
    params.set("tab", t);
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

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="ClassPass"
        description={
          shown === "bookings" && activeLocation
            ? `ClassPass bookings for ${activeLocation.name}. Switch location to see another’s.`
            : "Bookings ClassPass members make, placed on your rosters from ClassPass’s emails."
        }
        actions={<ImportState enabled={status.enabled} />}
      />

      <Tabs value={shown} onValueChange={choose} className="mb-6">
        <TabsList>
          <TabsTrigger value="bookings">
            Bookings{toDo > 0 && <span className="ml-1.5 tabular-nums opacity-80">{toDo}</span>}
          </TabsTrigger>
          <TabsTrigger value="setup">
            Setup
            {!guide.complete && (
              <span className="ml-1.5 tabular-nums opacity-80">
                {doneSteps}/{guide.steps.length}
              </span>
            )}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {shown === "bookings" ? (
        // Keyed on the location, so a switch starts each list at its first page.
        <div key={locationId ?? "all"} className="space-y-8">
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
          <RosterCheck differences={differences} unchecked={status.roster_check.unchecked} />
        </div>
      ) : (
        <div className="space-y-6">
          <ClassPassSetupGuide
            api={api}
            status={status}
            locations={locations}
            busy={busy}
            onEnable={() => act(() => setClassPassEnabled(api, true), "ClassPass import turned on.")}
            onCopy={copy}
            onMapped={afterReviewChange}
            onShowBookings={() => choose("bookings")}
            reviewRevision={reviewVersion}
          />
          <ImportSettings api={api} status={status} busy={busy} act={act} copy={copy} />
          <div id="classpass-locations" className="scroll-mt-20">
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
          <EmailActivity status={status} />
        </div>
      )}
    </div>
  );
}

/** The import's state beside the title: on, or off (bookings are held for review). */
function ImportState({ enabled }: { enabled: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm ${
        enabled ? "border-sage/40 bg-sage/10 text-ink" : "border-border bg-card text-muted"
      }`}
    >
      <span aria-hidden className={`h-2 w-2 rounded-full ${enabled ? "bg-sage" : "bg-border"}`} />
      {enabled ? "Import on" : "Import off"}
    </span>
  );
}

/** ClassPass's Daily Roster from the last week against the ClassPass bookings on the rosters. Changes nothing. */
function RosterCheck({
  differences,
  unchecked,
}: {
  /** The active location's. */
  differences: ClassPassRosterDifference[];
  /** Rosters no location could be worked out for, so at every location. */
  unchecked: ClassPassStatus["roster_check"]["unchecked"];
}) {
  const timezone = useStudioZone();
  const { visible, pagination } = usePaged(differences);
  return (
    <section aria-labelledby="classpass-roster-heading">
      <h2 id="classpass-roster-heading" className="text-base font-semibold text-ink">
        Roster check
        {differences.length > 0 && <span className="ml-1.5 font-normal text-muted">{differences.length}</span>}
      </h2>
      <p className="mb-3 mt-0.5 text-sm text-muted">
        {differences.length === 0
          ? "Your rosters match ClassPass’s Daily Rosters from the last week."
          : "Where ClassPass’s Daily Roster and your roster disagree. Book or cancel by hand where needed."}
      </p>
      {differences.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          <ul className="divide-y divide-border">
            {visible.map((d) => {
              const body = (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-ink">{d.member_name}</span>
                    <span className="block text-sm text-muted">
                      {d.class_name} · {formatDateTime(timezone, d.starts_at)}
                      {!d.class_id && " · no matching class"}
                    </span>
                  </span>
                  <span className="shrink-0 text-sm text-ink">{ROSTER_DIFFERENCE_LABELS[d.difference]}</span>
                </>
              );
              const key = `${d.difference}-${d.class_id ?? d.class_name}-${d.starts_at}-${d.member_name}-${d.booking_id ?? ""}`;
              return (
                <li key={key}>
                  {d.class_id ? (
                    <Link
                      href={`/admin/schedule/class/${d.class_id}`}
                      className="flex items-center gap-3 px-4 py-3 hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent sm:px-5"
                    >
                      {body}
                    </Link>
                  ) : (
                    <div className="flex items-center gap-3 px-4 py-3 sm:px-5">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
          <Pagination {...pagination} noun="roster differences" />
        </div>
      )}
      {unchecked.length > 0 && (
        <p role="status" className="mt-3 text-sm text-warning">
          {unchecked.length === 1 ? "1 roster" : `${unchecked.length} rosters`} couldn’t be checked because the
          location isn’t mapped: {[...new Set(unchecked.map((u) => u.location_name ?? "no location named"))].join(", ")}.
        </p>
      )}
    </section>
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
  act: (work: () => Promise<ClassPassSettings>, done: string) => Promise<void>;
  copy: (text: string, done: string) => Promise<void>;
}) {
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  return (
    <section className="divide-y divide-border rounded-xl border border-border bg-card shadow-soft">
      <div className="flex items-start justify-between gap-4 p-4 sm:px-6 sm:py-5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-ink">Import ClassPass bookings</h2>
          <p className="mt-0.5 text-sm text-muted">
            {status.enabled
              ? "On. New ClassPass bookings go straight onto your rosters."
              : "Off. Bookings that arrive are held for review."}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={status.enabled}
          aria-label="Import ClassPass bookings"
          disabled={busy}
          onClick={() =>
            act(
              () => setClassPassEnabled(api, !status.enabled),
              status.enabled ? "ClassPass import turned off." : "ClassPass import turned on.",
            )
          }
          className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors before:absolute before:-inset-2 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:opacity-50 ${
            status.enabled ? "bg-accent" : "bg-border"
          }`}
        >
          <span
            className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
              status.enabled ? "translate-x-5" : "translate-x-0.5"
            }`}
          />
        </button>
      </div>

      <div className="p-4 sm:px-6 sm:py-5">
        <h2 className="text-base font-semibold text-ink">Your ClassPass address</h2>
        <p className="mt-0.5 text-sm text-muted">Private to your studio. Use it only in your Gmail forwarding.</p>
        {status.address ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code className="min-w-0 break-all rounded-md border border-border bg-paper px-3 py-2 text-sm text-ink">
              {status.address}
            </code>
            <Button size="sm" variant="secondary" onClick={() => void copy(status.address!, "Address copied.")}>
              <Copy className="h-4 w-4" /> Copy
            </Button>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted">Your address isn’t ready yet. Check back shortly.</p>
        )}
        {confirmRegenerate ? (
          <div className="mt-3 rounded-lg border border-warning/40 bg-warning/5 p-3">
            <p className="text-sm text-ink">
              Replace this address? The current one stops working at once, and Gmail must forward to the new one.
            </p>
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                disabled={busy}
                onClick={async () => {
                  await act(() => regenerateClassPassAddress(api), "New ClassPass address made.");
                  setConfirmRegenerate(false);
                }}
              >
                Replace address
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmRegenerate(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button size="sm" variant="ghost" className="mt-2 -ml-3 text-muted" onClick={() => setConfirmRegenerate(true)}>
            <RefreshCw className="h-4 w-4" /> Replace address
          </Button>
        )}
      </div>
    </section>
  );
}

/** What has reached the ClassPass address: one line, then a count per outcome that has any. */
function EmailActivity({ status }: { status: ClassPassStatus }) {
  const timezone = useStudioZone();
  const { rows, total } = outcomeRows(status.counts);
  const some = rows.filter((r) => r.count > 0);
  return (
    <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:px-6 sm:py-5">
      <h2 className="text-base font-semibold text-ink">Emails received</h2>
      <p className="mt-0.5 text-sm text-muted">
        {status.last_received_at
          ? `${total} in all. Last one ${formatDateTime(timezone, status.last_received_at)}.`
          : "None yet."}
      </p>
      {some.length > 0 && (
        <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-sm">
          {some.map((row) => (
            <div key={row.outcome} className="flex items-baseline gap-1.5">
              <dt className="text-muted">{row.label}</dt>
              <dd className="font-semibold tabular-nums text-ink">{row.count}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
