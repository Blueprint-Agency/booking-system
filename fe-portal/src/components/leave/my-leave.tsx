"use client";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  FormSection,
  Input,
  Label,
  LoadFailure,
  NARROW,
  Notice,
  PageHeader,
  Pagination,
  RowAction,
  RowActions,
  Section,
  SelectMenu,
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
import { useRequestDeepLink } from "@/components/attention/deep-links";
import { BalanceCard } from "@/components/leave/balance-card";
import { withWantedFirst } from "@/lib/attention";
import { useBusy, useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";
import { cn } from "@/lib/utils";
import { openSignedUrl } from "@/lib/api";
import { LATEST_DATE, todayIso } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import {
  clashingSessions,
  formatLeaveDayRange,
  heldSessionLine,
  leaveErrorMessage,
  LEAVE_HALF_DAY_SUFFIX,
  LEAVE_TYPE_LABEL,
  OWN_LEAVE_PATH,
  supportingDocumentAction,
  type ApiLeaveBalance,
  type ApiOwnLeaveRequest,
  type HalfDay,
  type HeldSession,
  type LeaveType,
} from "@/lib/leave";

/**
 * My leave — the balances, the submission form, and my own request history.
 * The same page for an instructor and an admin: leave belongs to a staff
 * member, and both roles file it through the one `/portal/leave` mount.
 *
 * Every rule (balance, backdating, clashes) is enforced by the backend and its
 * refusal arrives as a ready-made sentence, which is what this page shows. It
 * deliberately re-derives none of them: the `min` on the date inputs is a hint
 * so the common mistake is hard to make, not the enforcement.
 */

/** What the server accepts. The `accept` attribute below is the same list as a
 *  convenience; the refusal that matters comes from the backend. */
const DOCUMENT_ACCEPT = "image/jpeg,image/png,application/pdf";

interface ApiLeaveResponse {
  leave_year: number;
  balances: ApiLeaveBalance[];
  requests: ApiOwnLeaveRequest[];
}

export function MyLeave() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const {
    data,
    failed,
    loading,
    reload: load,
  } = useList("my-leave", (api) => api.get<ApiLeaveResponse>(OWN_LEAVE_PATH), { scope: "my-leave" });
  const [submitting, runSubmit] = useBusy();
  /** What the last submission was told, kept on the form until the next one. */
  const [notice, setNotice] = useState<{ tone: "red" | "amber"; text: string; sessions: HeldSession[] } | null>(null);
  const { isBusy, run: runRow } = useRowBusy();
  // Apart from the changes, so neither holds the other up.
  const { run: runDocument } = useRowBusy();
  const [view, setView] = useState<"requests" | "away">("requests");

  const [type, setType] = useState<LeaveType>("annual");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [halfDay, setHalfDay] = useState<HalfDay>("none");
  const [reason, setReason] = useState("");
  // Optional, always: a request with no Supporting Document is still filed. The
  // second input is the "I'll bring the document later" path from the history table.
  const documentInput = useRef<HTMLInputElement>(null);
  const attachInput = useRef<HTMLInputElement>(null);
  const [attachTo, setAttachTo] = useState<string | null>(null);

  // Half days are single-date only (the backend refuses them on a range), so
  // the control is offered only then and the marker is dropped otherwise.
  const singleDate = !endDate || endDate === startDate;
  const requestedHalf: HalfDay = singleDate ? halfDay : "none";

  /** The request a bell link named: a new object each time one is followed, so the same link scrolls again. */
  const [highlight, setHighlight] = useState<{ id: string } | null>(null);
  useRequestDeepLink(
    data?.requests ?? [],
    loading,
    (r) => {
      setView("requests");
      setHighlight({ id: r.id });
    },
    () => void load(),
  );

  /** The upload is its own call, so a document that is refused (wrong type,
   *  too big) never costs the request that was already filed. */
  async function uploadDocument(id: string, file: File) {
    if (!api) return;
    const form = new FormData();
    form.append("file", file);
    await api.post(`${OWN_LEAVE_PATH}/${id}/document`, form);
  }

  async function submit() {
    if (!api) return;
    setNotice(null);
    const file = type === "annual" ? null : (documentInput.current?.files?.[0] ?? null);
    try {
      const created = await api.post<{ id: string; sessions_to_cover?: HeldSession[] }>(OWN_LEAVE_PATH, {
        type,
        start_date: startDate,
        // A single date is a one-day range — don't make people type it twice.
        end_date: endDate || startDate,
        half_day: requestedHalf,
        reason: reason.trim(),
      });
      if (file) {
        try {
          await uploadDocument(created.id, file);
          toast.success("Leave request submitted with your Supporting Document.");
        } catch (err) {
          // The request stands; only the file failed. Say so, and leave the
          // "Attach document" in the history row to try again with.
          toast.error(
            leaveErrorMessage(err, "Request submitted, but the document didn't upload"),
          );
        }
      } else {
        toast.success("Leave request submitted.");
      }
      if (created.sessions_to_cover?.length) {
        setNotice({
          tone: "amber",
          text: "Your request is sent. You're still down for these sessions, and the admins have been told they need a substitute:",
          sessions: created.sessions_to_cover,
        });
      }
      setStartDate("");
      setEndDate("");
      setHalfDay("none");
      setReason("");
      if (documentInput.current) documentInput.current.value = "";
      await load();
    } catch (err) {
      // On the form, not a toast: what to clear has to be read more than once.
      setNotice({
        tone: "red",
        text: leaveErrorMessage(err, "Couldn't submit that request"),
        sessions: clashingSessions(err),
      });
    }
  }

  /** Attach after the fact — file the leave at 6am, produce the document later. */
  function handleAttachPicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const id = attachTo;
    e.target.value = "";
    setAttachTo(null);
    if (!file || !id) return;
    void runRow(id, async () => {
      try {
        await uploadDocument(id, file);
        toast.success("Supporting Document attached.");
        await load();
      } catch (err) {
        toast.error(leaveErrorMessage(err, "Couldn't attach that document"));
      }
    });
  }

  function openDocument(id: string) {
    return runDocument(id, async () => {
      if (!api) return;
      try {
        await openSignedUrl(api, `${OWN_LEAVE_PATH}/${id}/document`);
      } catch (err) {
        toast.error(leaveErrorMessage(err, "Couldn't open that document"));
      }
    });
  }

  function transition(id: string, action: "withdraw" | "cancel") {
    return runRow(id, async () => {
      if (!api) return;
      try {
        await api.post(`${OWN_LEAVE_PATH}/${id}/${action}`);
        toast.success(action === "withdraw" ? "Request withdrawn." : "Leave cancelled.");
        await load();
      } catch (err) {
        toast.error(leaveErrorMessage(err, "Couldn't update that request"));
      }
    });
  }

  return (
    <div>
      <PageHeader title="My leave" overTabs />
      <UnderlineTabs
        id="my-leave"
        label="My leave"
        value={view}
        onChange={setView}
        onPage
        tabs={[
          { value: "requests", label: "Requests" },
          { value: "away", label: "Who’s away" },
        ]}
      />

      {/* Kept while the other tab is looked at: a request may be half typed. */}
      <div {...tabPanelProps("my-leave", "requests")} hidden={view !== "requests"} className="pt-4 md:pt-5">
        {!data ? (
          failed ? (
            <TableCard>
              <LoadFailure what="your leave" detail={failed.detail} onRetry={load} />
            </TableCard>
          ) : (
            view === "requests" && <ContentLoading label="Loading your leave" />
          )
        ) : (
          <>
            {failed && (
              <LoadFailure
                what="your leave"
                variant="inline"
                detail={failed.detail ?? "Showing what loaded earlier."}
                onRetry={load}
                className="mb-4"
              />
            )}
            <div className="mb-4 grid gap-2 sm:grid-cols-3 sm:gap-3">
              {data.balances.map((b) => (
                <BalanceCard key={b.type} balance={b} />
              ))}
            </div>

            <form
              className="mb-part md:mb-8"
              onSubmit={(e) => {
                e.preventDefault();
                void runSubmit(submit);
              }}
            >
              <FormSection title="Request leave">
                <div className="grid gap-4 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="leave-type">Type</Label>
                    <SelectMenu
                      id="leave-type"
                      value={type}
                      onChange={(v) => setType(v as LeaveType)}
                      options={[
                        { value: "annual", label: "Annual" },
                        { value: "medical", label: "Medical" },
                        { value: "study", label: "Study" },
                      ]}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="leave-start">First day</Label>
                    <Input
                      id="leave-start"
                      type="date"
                      required
                      max={LATEST_DATE}
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                      aria-describedby="leave-start-hint"
                    />
                    <p id="leave-start-hint" className="text-xs text-muted">
                      {type === "medical" ? "Up to 7 days ago" : "From tomorrow"}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="leave-end">Last day</Label>
                    <Input
                      id="leave-end"
                      type="date"
                      min={startDate || undefined}
                      max={LATEST_DATE}
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                      placeholder="Same day"
                      aria-describedby="leave-end-hint"
                    />
                    <p id="leave-end-hint" className="text-xs text-muted">
                      Blank for one day. Weekends count.
                    </p>
                  </div>
                </div>

                {singleDate && (
                  <div className="space-y-1.5 sm:max-w-[16rem]">
                    <Label htmlFor="leave-half">How much of the day</Label>
                    <SelectMenu
                      id="leave-half"
                      value={halfDay}
                      onChange={(v) => setHalfDay(v as HalfDay)}
                      options={[
                        { value: "none", label: "Full day", trailing: "1 day" },
                        { value: "morning", label: "Morning only, until 1pm", trailing: "0.5 days" },
                        { value: "afternoon", label: "Afternoon only, from 1pm", trailing: "0.5 days" },
                      ]}
                    />
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="leave-reason">Reason</Label>
                  <Textarea
                    id="leave-reason"
                    required
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="The admin sees this"
                  />
                </div>

                {/* Medical and study only — annual leave has nothing to evidence.
                    Optional: file the request now and attach the document later. */}
                {type !== "annual" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="leave-document">Supporting document · optional</Label>
                    <Input
                      id="leave-document"
                      ref={documentInput}
                      type="file"
                      accept={DOCUMENT_ACCEPT}
                      className="h-auto py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-warm file:px-2.5 file:py-1 file:text-xs file:text-ink"
                    />
                    <p className="text-xs text-muted">
                      JPG, PNG or PDF, up to 5MB. Only admins can open it. You can attach one later.
                    </p>
                  </div>
                )}

                {notice && (
                  <Notice tone={notice.tone} role={notice.tone === "red" ? "alert" : "status"}>
                    <p>{notice.text}</p>
                    {notice.sessions.length > 0 && (
                      <ul className="mt-2 list-disc space-y-1 pl-5">
                        {notice.sessions.map((s) => (
                          <li key={s.id}>{heldSessionLine(timezone, s)}</li>
                        ))}
                      </ul>
                    )}
                  </Notice>
                )}

                <div className="flex justify-end">
                  <Button
                    type="submit"
                    className="w-full sm:w-auto"
                    disabled={submitting || !startDate || !reason.trim()}
                  >
                    {submitting ? "Submitting…" : "Submit request"}
                  </Button>
                </div>
              </FormSection>
            </form>

            <Section title="Your requests">
              {data.requests.length === 0 ? (
                <EmptyState title="No leave requests yet." />
              ) : (
                <RequestTable
                  requests={data.requests}
                  highlight={highlight}
                  isBusy={isBusy}
                  onOpenDocument={(r) => void openDocument(r.id)}
                  onAttachDocument={(r) => {
                    setAttachTo(r.id);
                    attachInput.current?.click();
                  }}
                  onTransition={(r) => void transition(r.id, r.status === "pending" ? "withdraw" : "cancel")}
                />
              )}
            </Section>
          </>
        )}
      </div>

      {/* The studio's absences. Colleagues' rows arrive with no type or reason
          on them — the backend never sends those to an instructor. */}
      {view === "away" && (
        <div {...tabPanelProps("my-leave", "away")} className="pt-4 md:pt-5">
          <LeaveCalendar />
        </div>
      )}

      {/* One picker for every "Attach document" in the table above — the row it
          belongs to is `attachTo`, set just before it is clicked. */}
      <input
        ref={attachInput}
        type="file"
        accept={DOCUMENT_ACCEPT}
        hidden
        onChange={handleAttachPicked}
      />
    </div>
  );
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_4.5rem_3rem_6rem_10rem] @[900px]:grid-cols-[minmax(0,1fr)_6rem_4rem_7rem_18rem]";

function RequestTable({
  requests,
  highlight,
  isBusy,
  onOpenDocument,
  onAttachDocument,
  onTransition,
}: {
  requests: ApiOwnLeaveRequest[];
  highlight: { id: string } | null;
  isBusy: (id: string) => boolean;
  onOpenDocument: (r: ApiOwnLeaveRequest) => void;
  onAttachDocument: (r: ApiOwnLeaveRequest) => void;
  /** Withdraws a pending request, or cancels approved leave. */
  onTransition: (r: ApiOwnLeaveRequest) => void;
}) {
  const timezone = useStudioZone();
  const { visible, pagination } = usePaged(withWantedFirst(requests, highlight?.id ?? null), highlight, {
    keepPage: true,
  });
  const table = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (highlight)
      table.current
        ?.querySelector(`[data-request-id="${highlight.id}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [highlight]);

  // Mirrors the backend's rule: approved leave is only cancelled before it begins.
  const canTransition = (r: ApiOwnLeaveRequest) =>
    r.status === "pending" || (r.status === "approved" && r.start_date > todayIso(timezone));

  return (
    <div ref={table}>
      <TableCard>
        <DataTable label="Your leave requests">
          <TableHead columns={COLUMNS}>
            <ColumnHead>Dates</ColumnHead>
            <ColumnHead>Type</ColumnHead>
            <ColumnHead end>Days</ColumnHead>
            <ColumnHead>Status</ColumnHead>
            <ActionsHead />
          </TableHead>
          {visible.map((r) => {
            const document = supportingDocumentAction(r);
            return (
              <TableRow
                key={r.id}
                columns={COLUMNS}
                data-request-id={r.id}
                className={cn(r.id === highlight?.id && "bg-accent/5 ring-1 ring-inset ring-accent")}
              >
                <Cell>
                  <p className="font-semibold">
                    {formatLeaveDayRange(r.start_date, r.end_date)}
                    {LEAVE_HALF_DAY_SUFFIX[r.half_day]}
                  </p>
                  <p className={cn(NARROW, "text-xs text-muted")}>
                    {LEAVE_TYPE_LABEL[r.type]}, {r.days} {r.days === 1 ? "day" : "days"}
                  </p>
                  {r.reason && <p className="text-xs text-muted">{r.reason}</p>}
                  {r.decision_reason && <p className="text-xs text-muted">Admin: {r.decision_reason}</p>}
                </Cell>
                <Cell className={WIDE}>{LEAVE_TYPE_LABEL[r.type]}</Cell>
                <Cell end className={WIDE}>
                  {r.days}
                </Cell>
                <Cell>
                  <StatusTag status={r.status} />
                </Cell>
                {document || canTransition(r) ? (
                  <RowActions>
                    {document && (
                      <RowAction
                        disabled={document !== "open" && isBusy(r.id)}
                        onClick={() => (document === "open" ? onOpenDocument(r) : onAttachDocument(r))}
                      >
                        {document === "open" ? "Open document" : "Attach document"}
                      </RowAction>
                    )}
                    {canTransition(r) && (
                      <RowAction
                        danger={r.status === "approved"}
                        disabled={isBusy(r.id)}
                        onClick={() => onTransition(r)}
                      >
                        {r.status === "pending" ? "Withdraw" : "Cancel leave"}
                      </RowAction>
                    )}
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
