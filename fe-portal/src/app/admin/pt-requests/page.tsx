"use client";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useRequestDeepLink } from "@/components/attention/deep-links";
import { useAttention } from "@/components/attention/attention-provider";
import {
  Badge,
  EmptyState,
  FilterChips,
  LIST_ROW,
  ListHeader,
  LoadFailure,
  PageHeader,
  Pagination,
  usePaged,
} from "@/components/ui";
import { answeredElsewhere } from "@/lib/failed-read";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { PtRequestDrawer } from "@/components/pt-requests/pt-request-drawer";
import { ScheduleFromRequestDialog } from "@/components/pt-requests/schedule-from-request-dialog";
import { CancelPtDialog } from "@/components/pt-requests/cancel-pt-dialog";
import { cancelSession, ptCancelWording, sessionActionErrorMessage } from "@/lib/pt-manual";
import { formatRelative } from "@/lib/formatters";
import {
  type ApiPtRequest,
  type PtFilter,
  PT_FILTER_LABEL,
  PT_STATUS_TONE,
  PT_STATUS_SHORT,
  ptFilterFor,
  ptInFilter,
  ptRequestSummary,
  ptStatusLabel,
} from "@/lib/pt-requests";

const COLUMNS = "lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_8rem_8rem]";

// `useSearchParams` (the bell's `?request=` link) needs a Suspense boundary.
export default function PtRequestsPage() {
  return (
    <Suspense fallback={null}>
      <PtRequestsView />
    </Suspense>
  );
}

function PtRequestsView() {
  const { api, activeLocation, loading: wsLoading } = useWorkspace();
  const timezone = useStudioZone();
  // The bell's count follows what this page resolves, without waiting for the next poll.
  const { refresh: refreshAttention } = useAttention();

  const [requests, setRequests] = useState<ApiPtRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<PtFilter>("pending");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [schedFor, setSchedFor] = useState<ApiPtRequest | null>(null);
  const [cancelFor, setCancelFor] = useState<ApiPtRequest | null>(null);

  // Fetch every status for the active workspace location; tabs filter client-side
  // so the per-tab counts stay accurate.
  const load = useCallback(async () => {
    if (!api || !activeLocation) {
      setRequests([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<{ pt_requests: ApiPtRequest[] }>(
        "/portal/admin/pt-sessions",
        { status: "all", location_id: activeLocation.id },
      );
      setRequests(res.pt_requests ?? []);
    } catch (err) {
      // A `401` or maintenance is answered by the sign-in and the maintenance screen.
      if (!answeredElsewhere(err)) setError("Couldn't load PT requests.");
      setRequests([]);
    } finally {
      setLoading(false);
    }
  }, [api, activeLocation]);

  useEffect(() => {
    void load();
  }, [load]);

  // A link from the bell (`?request=`) opens that request's drawer, on the tab
  // for the status it has now.
  useRequestDeepLink(requests, loading || wsLoading, (r) => {
    setTab(ptFilterFor(r));
    setActiveId(r.id);
  });

  const filtered = useMemo(
    () =>
      requests
        .filter((r) => ptInFilter(r, tab))
        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [requests, tab],
  );
  // Paged client-side: the tab counts need every request anyway.
  const { visible, pagination } = usePaged(filtered, tab);
  const active = requests.find((r) => r.id === activeId) ?? null;
  const pendingCount = requests.filter((r) => r.status === "pending").length;
  const filters: PtFilter[] = ["pending", "scheduled", "cancelled", "attended", "all"];

  async function cancelWithNote(req: ApiPtRequest, note: string | null) {
    if (!api) return;
    await cancelSession(api, "admin", req.id, note);
    setActiveId(null);
    await load();
    refreshAttention();
  }

  return (
    <div className="space-y-6">
      <PageHeader title="PT Requests" />

      <FilterChips
        label="Filter requests"
        value={tab}
        onChange={setTab}
        options={filters.map((f) => ({
          value: f,
          // No count for a list that failed to load: it would read as 0.
          label: error
            ? PT_FILTER_LABEL[f]
            : `${PT_FILTER_LABEL[f]} (${requests.filter((r) => ptInFilter(r, f)).length})`,
        }))}
      />

      {error ? (
        <div className="rounded-lg border border-border bg-card">
          <LoadFailure what="the PT requests" onRetry={load} />
        </div>
      ) : loading || wsLoading ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card py-16 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading requests…
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          title={
            tab === "pending"
              ? "No pending requests."
              : tab === "scheduled"
              ? "No scheduled PT requests yet."
              : tab === "cancelled"
              ? "No cancelled requests."
              : tab === "attended"
              ? "No attended sessions yet."
              : "No requests."
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          <ListHeader columns={COLUMNS} labels={["Customer", "Request", "Status", "Received"]} />
          <ul className="divide-y divide-border">
            {visible.map((r) => {
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => setActiveId(r.id)}
                    className="block w-full px-4 py-3 text-left transition hover:bg-paper"
                  >
                    <div className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 ${LIST_ROW} ${COLUMNS}`}>
                      <div className="min-w-0 flex-1 lg:contents">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-words font-medium text-ink">{r.client.name}</span>
                          {r.origin === "portal" && <Badge tone="neutral">Manual</Badge>}
                        </div>
                        <div className="break-words text-xs text-muted">{ptRequestSummary(r)}</div>
                      </div>
                      <div className="ml-auto flex shrink-0 items-center gap-2 lg:contents">
                        <Badge tone={PT_STATUS_TONE[r.status]} className="justify-self-start">
                          {r.status === "cancelled_after_scheduled"
                            ? ptStatusLabel(r)
                            : PT_STATUS_SHORT[r.status]}
                        </Badge>
                        <span className="text-xs text-muted">
                          {formatRelative(r.created_at)}
                        </span>
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
          <Pagination {...pagination} noun="requests" />
        </div>
      )}

      {active && (
        <PtRequestDrawer
          request={active}
          onClose={() => setActiveId(null)}
          onSchedule={() => setSchedFor(active)}
          onCancel={() => setCancelFor(active)}
        />
      )}
      {cancelFor && (
        <CancelPtDialog
          open
          onOpenChange={(open) => !open && setCancelFor(null)}
          title={ptCancelWording(cancelFor).title}
          consequence={ptCancelWording(cancelFor).consequence}
          onConfirm={(note) => cancelWithNote(cancelFor, note)}
          errorMessage={(err) => sessionActionErrorMessage(err, "Couldn't cancel the request", timezone)}
        />
      )}
      {schedFor && (
        <ScheduleFromRequestDialog
          request={schedFor}
          onClose={() => setSchedFor(null)}
          onRequestUpdated={(updated) => {
            setRequests((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
            setSchedFor(updated);
          }}
          onScheduled={() => {
            setSchedFor(null);
            setActiveId(null);
            void load();
            refreshAttention();
          }}
        />
      )}

      {pendingCount > 0 && tab !== "pending" && (
        <p className="text-xs text-muted">
          {pendingCount} pending request{pendingCount === 1 ? "" : "s"} waiting for triage.
        </p>
      )}
    </div>
  );
}
