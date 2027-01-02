"use client";
import { Fragment, Suspense, useMemo, useState } from "react";
import { toast } from "sonner";
import { useAttention } from "@/components/attention/attention-provider";
import {
  ActionsHead,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  Facts,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  PRESSED,
  RowAction,
  RowActions,
  RowDetails,
  RowToggle,
  TableCard,
  TableHead,
  TableRow,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useWorkspace } from "@/lib/workspace-context";
import { useStudioZone } from "@/components/brand/brand-provider";
import { RequestText } from "@/components/pt-requests/request-text";
import { ScheduleFromRequestDialog } from "@/components/pt-requests/schedule-from-request-dialog";
import { requestDetailsId, requestRowId, useOpenedRequest } from "@/components/pt-requests/use-opened-request";
import { withWantedFirst } from "@/lib/attention";
import { formatDateTime, formatRelative } from "@/lib/formatters";
import { sessionTypeLabel } from "@/lib/pt-manual";
import { type PtProposedSlot, ptClassTypeName, ptPartnerDisplay, ptRequestSummary, ptSlotLabel } from "@/lib/pt-requests";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";

interface InstructorPtRequest {
  id: string;
  status: string;
  session_type: "1on1" | "2on1";
  message: string | null;
  created_at: string;
  expires_at: string | null;
  client: { id: string; name: string; email: string };
  class_type: { id: string; name: string } | null;
  location: { id: string; name: string };
  co_client: { clientId: string | null; name: string | null; email: string | null } | null;
  /**
   * The instructor the member's package is bound to. The queue only carries
   * requests this instructor may take, so a value here always means "bound to
   * you" — somebody else's bound request never arrives.
   */
  bound_instructor: { id: string; name: string } | null;
  slots: PtProposedSlot[];
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,1.1fr)_6rem_5.5rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_9rem_6rem]";

// `useSearchParams` (the bell's `?request=` link) needs a Suspense boundary.
export default function InstructorPtRequestsPage() {
  return (
    <Suspense fallback={null}>
      <InstructorPtRequestsView />
    </Suspense>
  );
}

/**
 * The pending PT requests this instructor may take, drawn as the Admin's PT
 * requests page is, but for every location at once: each row says which, so none
 * waits unseen at a location they weren't looking at. Scheduling one opens the
 * same dialog the Admin's does, and the session is theirs to run.
 */
function InstructorPtRequestsView() {
  const { accessibleLocations, loading: wsLoading } = useWorkspace();
  const timezone = useStudioZone();
  // The bell's count follows what this page resolves, without waiting for the next poll.
  const { refresh: refreshAttention } = useAttention();
  const [scheduling, setScheduling] = useState<InstructorPtRequest | null>(null);

  const { data, failed, loading, reload } = useList(
    "instructor-pt-requests",
    async (api) => {
      const res = await api.get<{ pt_requests: InstructorPtRequest[] }>("/portal/instructor/pt-requests");
      return res.pt_requests ?? [];
    },
    { scope: "instructor-pt-requests" },
  );
  const requests = wsLoading ? null : data;

  const { openId, toggle, close, linkedId, linkNo } = useOpenedRequest({
    items: requests ?? [],
    loading: loading || wsLoading,
    ready: !wsLoading,
    prepare: async (_id, opening) => {
      if (!opening) await reload();
    },
  });

  const newestFirst = useMemo(
    () => withWantedFirst([...(requests ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at)), linkedId),
    [requests, linkedId],
  );
  const { visible, pagination } = usePaged(newestFirst, linkNo);
  const namesLocation = accessibleLocations.length > 1;

  return (
    <div>
      <PageHeader title="PT requests" />

      {failed && requests && (
        <LoadFailure
          what="the PT requests"
          variant="inline"
          detail={failed.detail ?? "Showing what loaded earlier."}
          onRetry={reload}
          className="mb-4"
        />
      )}
      {!requests ? (
        failed ? (
          <TableCard>
            <LoadFailure what="the PT requests" detail={failed.detail} onRetry={reload} />
          </TableCard>
        ) : (
          <ContentLoading label="Loading the PT requests" />
        )
      ) : newestFirst.length === 0 ? (
        <EmptyState title="No pending requests." />
      ) : (
        <TableCard>
          <DataTable label="PT requests">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Customer</ColumnHead>
              <ColumnHead>Request</ColumnHead>
              <ColumnHead>Proposed slot</ColumnHead>
              <ColumnHead>Received</ColumnHead>
              <ActionsHead />
            </TableHead>
            {visible.map((r) => {
              // Everyone here is theirs to take, so "with you" would say nothing.
              const { what, when, who } = ptRequestSummary(timezone, {
                ...r,
                origin: "member",
                bound_instructor: null,
                session: null,
              });
              const details = [who, namesLocation && r.location.name].filter(Boolean).join(", ");
              const open = openId === r.id;
              return (
                <Fragment key={r.id}>
                  <TableRow
                    id={requestRowId(r.id)}
                    columns={COLUMNS}
                    className={cn(PRESSED, "scroll-mt-20", open && "bg-paper")}
                  >
                    <Cell>
                      <RowToggle open={open} onToggle={() => toggle(r.id)} controls={requestDetailsId(r.id)}>
                        {r.client.name}
                      </RowToggle>
                      <div className="pl-[22px] text-xs text-muted">
                        {r.bound_instructor && <p>Your member</p>}
                        <div className={NARROW}>
                          <p>{what}</p>
                          {details && <p>{details}</p>}
                          {when && <p>{when}</p>}
                        </div>
                      </div>
                    </Cell>
                    <Cell className={WIDE}>
                      {what}
                      {details && <p className="text-xs text-muted">{details}</p>}
                    </Cell>
                    <Cell className={WIDE}>{when ?? "–"}</Cell>
                    <Cell className="text-xs text-muted @[640px]:text-sm">{formatRelative(r.created_at)}</Cell>
                    <RowActions>
                      <RowAction onClick={() => setScheduling(r)} aria-label={`Schedule ${r.client.name}`}>
                        Schedule
                      </RowAction>
                    </RowActions>
                  </TableRow>
                  {open && (
                    <RowDetails id={requestDetailsId(r.id)}>
                      <Facts
                        items={[
                          ["Format", sessionTypeLabel(r.session_type)],
                          ["Preferred class type", ptClassTypeName(r.class_type)],
                          ["Proposed slots", r.slots.map((s) => ptSlotLabel(timezone, s)).join("\n") || "–"],
                          ["Location", r.location.name],
                          [
                            "Partner",
                            r.session_type === "2on1" &&
                              `${ptPartnerDisplay(r)}${r.co_client?.clientId ? "" : "\nNeeds an account"}`,
                          ],
                          ["Submitted", formatDateTime(timezone, r.created_at)],
                        ]}
                      />
                      <RequestText label="Message">{r.message}</RequestText>
                    </RowDetails>
                  )}
                </Fragment>
              );
            })}
          </DataTable>
          <Pagination {...pagination} noun="requests" />
        </TableCard>
      )}

      {scheduling && (
        <ScheduleFromRequestDialog
          role="instructor"
          request={scheduling}
          onClose={() => setScheduling(null)}
          onScheduled={() => {
            setScheduling(null);
            close();
            toast.success("Session scheduled, assigned to you.");
            void reload();
            refreshAttention();
          }}
        />
      )}
    </div>
  );
}
