"use client";
import { Fragment, Suspense, useMemo, useState } from "react";
import { useAttention } from "@/components/attention/attention-provider";
import {
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  PRESSED,
  RowDetails,
  RowToggle,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  UnderlineTabs,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { CancelPtDialog } from "@/components/pt-requests/cancel-pt-dialog";
import { PtRequestDetails } from "@/components/pt-requests/pt-request-details";
import { ScheduleFromRequestDialog } from "@/components/pt-requests/schedule-from-request-dialog";
import { requestDetailsId, requestRowId, useOpenedRequest } from "@/components/pt-requests/use-opened-request";
import { withWantedFirst } from "@/lib/attention";
import { cancelSession, ptCancelWording, sessionActionErrorMessage } from "@/lib/pt-manual";
import { formatRelative } from "@/lib/formatters";
import {
  type ApiPtRequest,
  type PtFilter,
  PT_FILTER_LABEL,
  PT_STATUS,
  ptFilterFor,
  ptInFilter,
  ptRequestSummary,
  ptSessionOutcome,
} from "@/lib/pt-requests";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";

const TABS: PtFilter[] = ["pending", "scheduled", "attended", "cancelled", "all"];

const EMPTY: Record<PtFilter, string> = {
  pending: "No pending requests.",
  scheduled: "No scheduled requests yet.",
  attended: "No attended sessions yet.",
  cancelled: "No cancelled requests.",
  all: "No requests yet.",
};

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_6rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_9rem]";
/** With what became of each: its status, or what a cancel did with its session. */
const COLUMNS_WITH_STATE =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_6.5rem_5.5rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_9rem_9rem]";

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
  const locationId = activeLocation?.id ?? null;

  const [tab, setTab] = useState<PtFilter>("pending");
  const [schedFor, setSchedFor] = useState<ApiPtRequest | null>(null);
  const [cancelFor, setCancelFor] = useState<ApiPtRequest | null>(null);

  // Every status of the active location's: the tabs filter here, so each count is right.
  const { data, failed, loading, reload, setData } = useList(
    `pt-requests-${locationId}`,
    async (api) => {
      if (!locationId) return [];
      const res = await api.get<{ pt_requests: ApiPtRequest[] }>("/portal/admin/pt-sessions", {
        status: "all",
        location_id: locationId,
      });
      return res.pt_requests ?? [];
    },
    { scope: "pt-requests" },
  );
  const requests = wsLoading ? null : data;

  const { openId, toggle, close, linkedId, linkNo } = useOpenedRequest({
    items: requests ?? [],
    loading: loading || wsLoading,
    ready: !wsLoading,
    prepare: async (_id, opening) => {
      if (!opening) await reload();
    },
    onLink: (r) => setTab(ptFilterFor(r)),
  });

  const shown = useMemo(
    () =>
      withWantedFirst(
        (requests ?? []).filter((r) => ptInFilter(r, tab)).sort((a, b) => b.created_at.localeCompare(a.created_at)),
        linkedId,
      ),
    [requests, tab, linkedId],
  );
  const { visible, pagination } = usePaged(shown, `${tab}-${linkNo}`);

  async function cancelWithNote(req: ApiPtRequest, note: string | null) {
    if (!api) return;
    await cancelSession(api, "admin", req.id, note);
    close();
    await reload();
    refreshAttention();
  }

  const withState = tab === "all" || tab === "cancelled";
  const columns = withState ? COLUMNS_WITH_STATE : COLUMNS;

  return (
    <div>
      <PageHeader title="PT requests" overTabs />
      <UnderlineTabs
        id="pt-requests"
        label="PT requests"
        value={tab}
        onChange={(next) => {
          setTab(next);
          close();
        }}
        onPage
        tabs={TABS.map((value) => ({
          value,
          label: PT_FILTER_LABEL[value],
          count: requests?.filter((r) => ptInFilter(r, value)).length,
        }))}
      />

      <div {...tabPanelProps("pt-requests", tab)} className="pt-4 md:pt-5">
        {failed && requests && (
          <LoadFailure what="the PT requests" variant="inline" detail="Showing what loaded earlier." onRetry={reload} className="mb-4" />
        )}
        {!requests ? (
          failed ? (
            <TableCard>
              <LoadFailure what="the PT requests" onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the PT requests" />
          )
        ) : shown.length === 0 ? (
          <EmptyState title={EMPTY[tab]} />
        ) : (
          <TableCard>
            <DataTable label="PT requests">
              <TableHead columns={columns}>
                <ColumnHead>Customer</ColumnHead>
                <ColumnHead>Request</ColumnHead>
                <ColumnHead>{tab === "pending" ? "Proposed slot" : "Time"}</ColumnHead>
                {withState && <ColumnHead>{tab === "all" ? "Status" : "Session"}</ColumnHead>}
                <ColumnHead>Received</ColumnHead>
              </TableHead>
              {visible.map((r) => {
                const { what, when, who } = ptRequestSummary(timezone, r);
                const outcome = ptSessionOutcome(r);
                const age = formatRelative(r.created_at);
                const open = openId === r.id;
                return (
                  <Fragment key={r.id}>
                    <TableRow
                      id={requestRowId(r.id)}
                      columns={columns}
                      className={cn(PRESSED, "scroll-mt-20", open && "bg-paper")}
                    >
                      <Cell>
                        <RowToggle open={open} onToggle={() => toggle(r.id)} controls={requestDetailsId(r.id)}>
                          {r.client.name}
                        </RowToggle>
                        <div className={cn(NARROW, "pl-[22px] text-xs text-muted")}>
                          <p>{what}</p>
                          {when && <p>{when}</p>}
                          {who && <p>{who}</p>}
                          {withState && outcome && <p>Session {outcome.toLowerCase()}</p>}
                          {tab === "all" && <p>{age}</p>}
                        </div>
                      </Cell>
                      <Cell className={WIDE}>
                        {what}
                        {who && <p className="text-xs text-muted">{who}</p>}
                      </Cell>
                      <Cell className={WIDE}>{when ?? "–"}</Cell>
                      {tab === "all" && (
                        <Cell>
                          <StatusTag status={PT_STATUS[r.status]} />
                          {outcome && <p className={cn(WIDE, "mt-0.5 text-xs text-muted")}>Session {outcome.toLowerCase()}</p>}
                        </Cell>
                      )}
                      {tab === "cancelled" && (
                        <Cell className={WIDE}>{outcome ?? "–"}</Cell>
                      )}
                      <Cell className={cn("text-xs text-muted @[640px]:text-sm", tab === "all" && WIDE)}>{age}</Cell>
                    </TableRow>
                    {open && (
                      <RowDetails id={requestDetailsId(r.id)}>
                        <PtRequestDetails request={r} onSchedule={() => setSchedFor(r)} onCancel={() => setCancelFor(r)} />
                      </RowDetails>
                    )}
                  </Fragment>
                );
              })}
            </DataTable>
            <Pagination {...pagination} noun="requests" />
          </TableCard>
        )}
      </div>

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
            setData((prev) => prev && prev.map((r) => (r.id === updated.id ? updated : r)));
            setSchedFor(updated);
          }}
          onScheduled={() => {
            setSchedFor(null);
            close();
            void reload();
            refreshAttention();
          }}
        />
      )}
    </div>
  );
}
