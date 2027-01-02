"use client";
import { Suspense, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  Dialog,
  DialogFooter,
  EmptyState,
  Label,
  LoadFailure,
  NARROW,
  PageHeader,
  Pagination,
  RowAction,
  RowActions,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  tabPanelProps,
  Textarea,
  UnderlineTabs,
  usePaged,
  WIDE,
} from "@/components/ui";
import { LeaveCalendar } from "@/components/leave-calendar";
import { useAttention } from "@/components/attention/attention-provider";
import { useRequestDeepLink } from "@/components/attention/deep-links";
import { useStudioZone } from "@/components/brand/brand-provider";
import { withWantedFirst } from "@/lib/attention";
import { useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";
import { openSignedUrl } from "@/lib/api";
import { todayIso } from "@/lib/formatters";
import {
  formatLeaveDayRange,
  leaveErrorMessage,
  LEAVE_HALF_DAY_SUFFIX,
  LEAVE_TYPE_LABEL,
  type LeaveStatus,
  type LeaveType,
} from "@/lib/leave";
import { cn } from "@/lib/utils";

/**
 * The leave queue — every staff member's requests, admins' beside
 * instructors', and the decision on each.
 *
 * Admins land here; the backend gates the mount, so there is
 * no role branch in this file. Any admin decides any request, their own
 * included. Whether a request can be approved, rejected or revoked is the
 * server's call — the buttons below mirror those rules so the common mistake is
 * hard to make, and the server refuses regardless.
 */

interface ApiAdminLeaveRequest {
  id: string;
  /** Who filed it. */
  applicant: { id: string; name: string; email: string; role: "admin" | "instructor" };
  type: LeaveType;
  start_date: string;
  end_date: string;
  half_day: "none" | "morning" | "afternoon";
  days: number;
  leave_year: number;
  status: LeaveStatus;
  reason: string;
  decision_reason: string | null;
  created_at: string;
  /** Whether there is a Supporting Document to ask the server for. */
  has_supporting_document: boolean;
}

const STAGES = ["pending", "approved", "rejected"] as const;
/** Withdrawn, cancelled and revoked requests have no tab of their own: they are under All. */
type Filter = (typeof STAGES)[number] | "all";
type Tab = Filter | "away";

const EMPTY: Record<Filter, string> = {
  pending: "Nothing is waiting for a decision.",
  approved: "No approved requests.",
  rejected: "No rejected requests.",
  all: "No leave requests yet.",
};

const ROLE_LABEL = { admin: "Admin", instructor: "Instructor" } as const;

const stageOf = (status: LeaveStatus): Filter => STAGES.find((s) => s === status) ?? "all";
const dayCount = (days: number) => `${days} ${days === 1 ? "day" : "days"}`;

// `useSearchParams` (the bell's `?request=` link) needs a Suspense boundary.
export default function AdminLeavePage() {
  return (
    <Suspense fallback={null}>
      <AdminLeaveView />
    </Suspense>
  );
}

function AdminLeaveView() {
  const { api } = useWorkspace();
  // The bell's count and the Leave badge follow a decision without waiting for the next poll.
  const { refresh: refreshAttention } = useAttention();
  /** The request a bell link named: a new object each time one is followed, so the same link scrolls again. */
  const [highlight, setHighlight] = useState<{ id: string } | null>(null);
  const [tab, setTab] = useState<Tab>("pending");
  const { isBusy, run } = useRowBusy();
  // Apart from the decisions, so neither holds the other up.
  const { run: runDocument } = useRowBusy();
  const [rejecting, setRejecting] = useState<ApiAdminLeaveRequest | null>(null);
  const [rejectReason, setRejectReason] = useState("");

  // Every status at once: the tabs divide it here, so their counts agree with the rows.
  const {
    data: requests,
    failed,
    loading,
    reload,
  } = useList(
    "leave",
    async (api) =>
      (await api.get<{ leave_requests: ApiAdminLeaveRequest[] }>("/portal/admin/leave", { status: "all" }))
        .leave_requests ?? [],
    { scope: "leave" },
  );

  useRequestDeepLink(
    requests ?? [],
    loading,
    (r) => {
      setTab(stageOf(r.status));
      setHighlight({ id: r.id });
    },
    () => void reload(),
  );

  const inTab = (t: Filter) => requests?.filter((r) => t === "all" || r.status === t);

  function decide(r: ApiAdminLeaveRequest, action: "approve" | "revoke") {
    return run(
      r.id,
      async () => {
        if (!api) return;
        try {
          await api.post(`/portal/admin/leave/${r.id}/${action}`);
          toast.success(action === "approve" ? "Leave approved." : "Leave revoked.");
          await reload();
          refreshAttention();
        } catch (err) {
          toast.error(leaveErrorMessage(err, "Couldn't update that request"));
        }
      },
      action === "revoke"
        ? {
            title: `Revoke ${r.applicant.name}’s approved leave?`,
            body: `${formatLeaveDayRange(r.start_date, r.end_date)}. The days go back into their balance.`,
            action: "Revoke leave",
          }
        : undefined,
    );
  }

  async function submitRejection() {
    if (!rejecting) return;
    await run(rejecting.id, async () => {
      if (!api) return;
      try {
        await api.post(`/portal/admin/leave/${rejecting.id}/reject`, { reason: rejectReason.trim() });
        toast.success("Request rejected.");
        setRejecting(null);
        setRejectReason("");
        await reload();
        refreshAttention();
      } catch (err) {
        toast.error(leaveErrorMessage(err, "Couldn't reject that request"));
      }
    });
  }

  /** The document is never in the list: the server mints a short-lived signed URL for each press. */
  function openDocument(id: string) {
    return runDocument(id, async () => {
      if (!api) return;
      try {
        await openSignedUrl(api, `/portal/admin/leave/${id}/document`);
      } catch (err) {
        toast.error(leaveErrorMessage(err, "Couldn't open that document"));
      }
    });
  }

  const shown = tab === "away" ? undefined : inTab(tab);
  const rejectBusy = rejecting !== null && isBusy(rejecting.id);

  return (
    <div>
      <PageHeader title="Leave" overTabs />
      <UnderlineTabs<Tab>
        id="leave"
        label="Leave"
        value={tab}
        onChange={setTab}
        onPage
        tabs={[
          // What a decision needs comes first, in view on the narrowest phone; then what was decided.
          { value: "pending", label: "Pending", count: inTab("pending")?.length },
          { value: "away", label: "Who’s away" },
          { value: "approved", label: "Approved", count: inTab("approved")?.length },
          { value: "rejected", label: "Rejected", count: inTab("rejected")?.length },
          { value: "all", label: "All", count: requests?.length },
        ]}
      />

      <div {...tabPanelProps("leave", tab)} className="pt-4 md:pt-5">
        {tab === "away" ? (
          <LeaveCalendar />
        ) : !shown ? (
          failed ? (
            <TableCard>
              <LoadFailure what="the leave requests" detail={failed.detail} onRetry={reload} />
            </TableCard>
          ) : (
            <ContentLoading label="Loading the leave requests" />
          )
        ) : (
          <>
            {failed && (
              <LoadFailure
                what="the leave requests"
                variant="inline"
                detail={failed.detail ?? "Showing what loaded earlier."}
                onRetry={reload}
                className="mb-4"
              />
            )}
            {shown.length === 0 ? (
              <EmptyState title={EMPTY[tab]} />
            ) : (
              <RequestTable
                key={tab}
                requests={shown}
                showStatus={tab === "all"}
                highlight={highlight}
                isBusy={isBusy}
                onApprove={(r) => void decide(r, "approve")}
                onRevoke={(r) => void decide(r, "revoke")}
                onReject={(r) => {
                  setRejectReason("");
                  setRejecting(r);
                }}
                onOpenDocument={(r) => void openDocument(r.id)}
              />
            )}
          </>
        )}
      </div>

      <Dialog
        open={rejecting !== null}
        onOpenChange={(open) => !open && setRejecting(null)}
        title="Reject leave request"
        busy={rejectBusy}
        description={
          rejecting
            ? `${rejecting.applicant.name}, ${formatLeaveDayRange(rejecting.start_date, rejecting.end_date)}`
            : undefined
        }
      >
        <div className="space-y-1.5">
          <Label htmlFor="reject-reason">Reason</Label>
          <Textarea
            id="reject-reason"
            required
            maxLength={500}
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
          />
          <p className="text-xs text-muted">Required. They will see it.</p>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setRejecting(null)} disabled={rejectBusy}>
            Cancel
          </Button>
          <Button onClick={() => void submitRejection()} disabled={!rejectReason.trim() || rejectBusy}>
            Reject request
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_4.5rem_3rem_10.5rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_5.5rem_4rem_12rem]";
const COLUMNS_WITH_STATUS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_4.5rem_2.5rem_5.5rem_10.5rem] @[900px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_5rem_3rem_6.5rem_12rem]";

function RequestTable({
  requests,
  showStatus,
  highlight,
  isBusy,
  onApprove,
  onReject,
  onRevoke,
  onOpenDocument,
}: {
  requests: ApiAdminLeaveRequest[];
  /** Only under All, where it differs from row to row. */
  showStatus: boolean;
  highlight: { id: string } | null;
  isBusy: (id: string) => boolean;
  onApprove: (r: ApiAdminLeaveRequest) => void;
  onReject: (r: ApiAdminLeaveRequest) => void;
  onRevoke: (r: ApiAdminLeaveRequest) => void;
  onOpenDocument: (r: ApiAdminLeaveRequest) => void;
}) {
  const timezone = useStudioZone();
  const { visible, pagination } = usePaged(withWantedFirst(requests, highlight?.id ?? null), highlight, {
    keepPage: true,
  });
  const table = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (highlight) table.current?.querySelector(`[data-leave-id="${highlight.id}"]`)?.scrollIntoView({ block: "center" });
  }, [highlight]);

  // Mirrors the server rule: approved leave is only revocable before it starts.
  const revocable = (r: ApiAdminLeaveRequest) => r.status === "approved" && r.start_date > todayIso(timezone);
  const columns = showStatus ? COLUMNS_WITH_STATUS : COLUMNS;

  return (
    <div ref={table}>
      <TableCard>
        <DataTable label="Leave requests">
          <TableHead columns={columns}>
            <ColumnHead>Staff member</ColumnHead>
            <ColumnHead>Dates</ColumnHead>
            <ColumnHead>Type</ColumnHead>
            <ColumnHead end>Days</ColumnHead>
            {showStatus && <ColumnHead>Status</ColumnHead>}
            <ActionsHead />
          </TableHead>
          {visible.map((r) => {
            const dates = `${formatLeaveDayRange(r.start_date, r.end_date)}${LEAVE_HALF_DAY_SUFFIX[r.half_day]}`;
            const why = (
              <>
                {r.reason && <p className="text-xs text-muted">{r.reason}</p>}
                {r.decision_reason && <p className="text-xs text-muted">Decision: {r.decision_reason}</p>}
                {r.has_supporting_document && (
                  <button
                    type="button"
                    className="rounded-sm text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    onClick={() => onOpenDocument(r)}
                  >
                    Open document
                  </button>
                )}
              </>
            );
            return (
              <TableRow
                key={r.id}
                columns={columns}
                data-leave-id={r.id}
                className={cn(r.id === highlight?.id && "bg-accent/5 ring-1 ring-inset ring-accent")}
              >
                <Cell>
                  <p className="font-semibold">{r.applicant.name}</p>
                  <p className="text-xs text-muted">
                    {ROLE_LABEL[r.applicant.role]}, {r.applicant.email}
                  </p>
                  <div className={cn(NARROW, "mt-1")}>
                    <p>{dates}</p>
                    <p className="text-xs text-muted">
                      {LEAVE_TYPE_LABEL[r.type]}
                      {showStatus && `, ${dayCount(r.days)}`}
                    </p>
                    {why}
                  </div>
                </Cell>
                <Cell className={WIDE}>
                  <p>{dates}</p>
                  {why}
                </Cell>
                <Cell className={WIDE}>{LEAVE_TYPE_LABEL[r.type]}</Cell>
                <Cell end className={cn(showStatus && WIDE)}>
                  {r.days}
                  <span className={NARROW}> {r.days === 1 ? "day" : "days"}</span>
                </Cell>
                {showStatus && (
                  <Cell>
                    <StatusTag status={r.status} />
                  </Cell>
                )}
                {r.status === "pending" ? (
                  <Cell className="col-span-full mt-2 @[640px]:col-span-1 @[640px]:-my-1">
                    <div className="flex flex-wrap gap-2 @[640px]:justify-end">
                      <Button
                        size="sm"
                        disabled={isBusy(r.id)}
                        // The second press of a double one would land on the request that took this one's place.
                        onClick={(e) => e.detail < 2 && onApprove(r)}
                        aria-label={`Approve ${r.applicant.name}, ${dates}`}
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy(r.id)}
                        onClick={() => onReject(r)}
                        aria-label={`Reject ${r.applicant.name}, ${dates}`}
                      >
                        Reject
                      </Button>
                    </div>
                  </Cell>
                ) : revocable(r) ? (
                  <RowActions>
                    <RowAction
                      danger
                      disabled={isBusy(r.id)}
                      onClick={() => onRevoke(r)}
                      aria-label={`Revoke ${r.applicant.name}, ${dates}`}
                    >
                      Revoke
                    </RowAction>
                  </RowActions>
                ) : (
                  <Cell className={WIDE} />
                )}
              </TableRow>
            );
          })}
        </DataTable>
        <Pagination {...pagination} noun="leave requests" />
      </TableCard>
    </div>
  );
}
