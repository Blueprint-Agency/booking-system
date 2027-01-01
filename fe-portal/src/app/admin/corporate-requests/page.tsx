"use client";
import { Fragment, Suspense, useMemo, useState } from "react";
import { useAttention } from "@/components/attention/attention-provider";
import {
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  Facts,
  LoadFailure,
  NARROW,
  Notice,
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
import { withWantedFirst } from "@/lib/attention";
import { scheduleErrorMessage } from "@/lib/schedule";
import { RequestText } from "@/components/pt-requests/request-text";
import { requestDetailsId, requestRowId, useOpenedRequest } from "@/components/pt-requests/use-opened-request";
import { ScheduleFromCorporateRequestDialog } from "@/components/corporate-requests/schedule-from-corporate-request-dialog";
import { formatDateTime, formatRelative } from "@/lib/formatters";
import { STATUS } from "@/lib/status";
import { useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";
import type { CorporateRequest, CorporateRequestStatus } from "@/types";

type Filter = CorporateRequestStatus | "all";

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_minmax(0,1fr)_6.5rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.4fr)_minmax(0,1fr)_9rem]";
const COLUMNS_WITH_STATUS =
  "@[640px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_minmax(0,1fr)_6rem_5.5rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.4fr)_minmax(0,1fr)_7rem_9rem]";

// No counts: the backend is asked for one stage at a time.
const TABS: { value: Filter; label: string }[] = [
  { value: "pending", label: "Pending" },
  { value: "scheduled", label: "Scheduled" },
  { value: "attended", label: "Attended" },
  { value: "cancelled", label: "Cancelled" },
  { value: "all", label: "All" },
];

const EMPTY: Record<Filter, string> = {
  pending: "No pending requests.",
  scheduled: "No scheduled requests yet.",
  attended: "No attended sessions yet.",
  cancelled: "No cancelled requests.",
  all: "No requests yet.",
};

// API JSON → camelCase domain shape (matches src/types CorporateRequest).
interface ApiCorporateRequest {
  id: string;
  status: CorporateRequestStatus;
  preferred_location: string | null;
  message: string | null;
  created_at: string;
  resolved_at: string | null;
  client: { id: string; name: string; email: string; photo_url: string | null };
  package: { id: string; name: string };
  session: null | {
    id: string;
    starts_at: string;
    ends_at: string;
    location_name: string | null;
    instructor_name: string | null;
  };
}

function fromApi(r: ApiCorporateRequest): CorporateRequest {
  return {
    id: r.id,
    status: r.status,
    preferredLocation: r.preferred_location,
    message: r.message,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    client: r.client,
    package: r.package,
    session: r.session
      ? {
          id: r.session.id,
          startsAt: r.session.starts_at,
          endsAt: r.session.ends_at,
          locationName: r.session.location_name,
          instructorName: r.session.instructor_name,
        }
      : null,
  };
}

// `useSearchParams` (the bell's `?request=` link) needs a Suspense boundary.
export default function CorporateRequestsPage() {
  return (
    <Suspense fallback={null}>
      <CorporateRequestsView />
    </Suspense>
  );
}

function CorporateRequestsView() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  // The bell's count follows what this page resolves, without waiting for the next poll.
  const { refresh: refreshAttention } = useAttention();
  const [tab, setTab] = useState<Filter>("pending");
  // A cancel or mark-attended the backend refused, with its reason. Said in that
  // request's row, or on the page when its row was closed meanwhile.
  const [refused, setRefused] = useState<{ id: string; message: string } | null>(null);
  const [schedFor, setSchedFor] = useState<CorporateRequest | null>(null);
  const { isBusy, run } = useRowBusy();

  const { data: requests, failed, loading, reload } = useList(
    `corporate-requests-${tab}`,
    async (api) => {
      const res = await api.get<{ corporate_requests: ApiCorporateRequest[] }>("/portal/admin/corporate-requests", {
        status: tab,
      });
      return res.corporate_requests.map(fromApi);
    },
    { scope: "corporate-requests" },
  );

  const { openId, toggle, close, linkedId, linkNo } = useOpenedRequest({
    items: requests ?? [],
    loading,
    ready: api !== null,
    // The list holds one status at a time, so first the tab for the one the request has now.
    prepare: async (id, opening) => {
      if (!api) return;
      try {
        const res = await api.get<{ corporate_request: ApiCorporateRequest }>(`/portal/admin/corporate-requests/${id}`);
        const { status } = res.corporate_request;
        if (status !== tab) setTab(status);
        else if (!opening) await reload();
      } catch {
        // Not found: the page stays as it is.
      }
    },
    onLink: () => setRefused(null),
  });

  const shown = useMemo(() => withWantedFirst(requests ?? [], linkedId), [requests, linkedId]);
  const { visible, pagination } = usePaged(shown, `${tab}-${linkNo}`);

  async function act(id: string, action: "cancel" | "attended") {
    if (!api) return;
    setRefused(null);
    try {
      await api.post(`/portal/admin/corporate-requests/${id}/${action}`);
    } catch (err) {
      setRefused({ id, message: scheduleErrorMessage(err, "Failed", timezone) });
      return;
    }
    close(id);
    await reload();
    refreshAttention();
  }

  const columns = tab === "all" ? COLUMNS_WITH_STATUS : COLUMNS;
  const refusedInRow = refused !== null && refused.id === openId && visible.some((r) => r.id === openId);

  return (
    <div>
      <PageHeader title="Corporate requests" overTabs />
      <UnderlineTabs
        id="corporate-requests"
        label="Corporate requests"
        value={tab}
        onChange={(next) => {
          setTab(next);
          close();
          setRefused(null);
        }}
        onPage
        tabs={TABS}
      />

      <div {...tabPanelProps("corporate-requests", tab)} className="pt-4 md:pt-5">
        {refused && !refusedInRow && (
          <Notice tone="red" className="mb-4">
            {refused.message}
          </Notice>
        )}
        {failed && requests && (
          <LoadFailure
            what="the corporate requests"
            variant="inline"
            detail="Showing what loaded earlier."
            onRetry={reload}
            className="mb-4"
          />
        )}
        {!requests ? (
          failed ? (
            <TableCard>
              <LoadFailure what="the corporate requests" onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the corporate requests" />
          )
        ) : requests.length === 0 ? (
          <EmptyState title={EMPTY[tab]} />
        ) : (
          <TableCard>
            <DataTable label="Corporate requests">
              <TableHead columns={columns}>
                <ColumnHead>Customer</ColumnHead>
                <ColumnHead>Package</ColumnHead>
                <ColumnHead>{tab === "pending" ? "Preferred location" : "Session"}</ColumnHead>
                {tab === "all" && <ColumnHead>Status</ColumnHead>}
                <ColumnHead>Received</ColumnHead>
              </TableHead>
              {visible.map((r) => {
                const open = openId === r.id;
                const when = r.session && formatDateTime(timezone, r.session.startsAt);
                const age = formatRelative(r.createdAt);
                return (
                  <Fragment key={r.id}>
                    <TableRow
                      id={requestRowId(r.id)}
                      columns={columns}
                      className={cn(PRESSED, "scroll-mt-20", open && "bg-paper")}
                    >
                      <Cell>
                        <RowToggle
                          open={open}
                          onToggle={() => {
                            toggle(r.id);
                            setRefused(null);
                          }}
                          controls={requestDetailsId(r.id)}
                        >
                          {r.client.name}
                        </RowToggle>
                        <div className={cn(NARROW, "pl-[22px] text-xs text-muted")}>
                          <p>{r.package.name}</p>
                          {when && <p>{when}</p>}
                          {tab === "all" && <p>{age}</p>}
                        </div>
                      </Cell>
                      <Cell className={WIDE}>{r.package.name}</Cell>
                      <Cell className={WIDE}>{(tab === "pending" ? r.preferredLocation : when) || "–"}</Cell>
                      {tab === "all" && (
                        <Cell>
                          <StatusTag status={r.status} />
                        </Cell>
                      )}
                      <Cell className={cn("text-xs text-muted @[640px]:text-sm", tab === "all" && WIDE)}>{age}</Cell>
                    </TableRow>
                    {open && (
                      <RowDetails id={requestDetailsId(r.id)}>
                        <CorporateRequestDetails
                          request={r}
                          busy={isBusy(r.id)}
                          refusal={refused?.id === r.id ? refused.message : null}
                          onSchedule={() => setSchedFor(r)}
                          onCancel={() => void run(r.id, () => act(r.id, "cancel"))}
                          onAttended={() => void run(r.id, () => act(r.id, "attended"))}
                        />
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

      {schedFor && (
        <ScheduleFromCorporateRequestDialog
          request={schedFor}
          onClose={() => setSchedFor(null)}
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

function CorporateRequestDetails({
  request: r,
  busy,
  refusal,
  onSchedule,
  onCancel,
  onAttended,
}: {
  request: CorporateRequest;
  busy: boolean;
  /** Why the last action on this request was refused. */
  refusal: string | null;
  onSchedule: () => void;
  onCancel: () => void;
  onAttended: () => void;
}) {
  const timezone = useStudioZone();
  return (
    <>
      <Facts
        items={[
          ["Email", r.client.email],
          ["Package", r.package.name],
          [
            "Scheduled for",
            r.session &&
              `${formatDateTime(timezone, r.session.startsAt)} to ${formatDateTime(timezone, r.session.endsAt)}`,
          ],
          ["Location", r.session && (r.session.locationName ?? "–")],
          ["Instructor", r.session && (r.session.instructorName ?? "–")],
          ["Preferred location", r.preferredLocation],
          ["Submitted", formatDateTime(timezone, r.createdAt)],
          [STATUS[r.status].label, r.status !== "pending" && r.resolvedAt && formatDateTime(timezone, r.resolvedAt)],
        ]}
      />
      <RequestText label="Notes">{r.message}</RequestText>
      {refusal && <Notice tone="red">{refusal}</Notice>}
      {r.status === "pending" && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={onSchedule} disabled={busy}>
            Schedule
          </Button>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel request
          </Button>
        </div>
      )}
      {r.status === "scheduled" && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={onAttended} disabled={busy}>
            Mark attended
          </Button>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel session
          </Button>
        </div>
      )}
    </>
  );
}
