"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarOff, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Label,
  LoadFailure,
  PageHeader,
  Select,
  Textarea,
} from "@/components/ui";
import { answeredElsewhere } from "@/lib/failed-read";
import { LeaveCalendar } from "@/components/leave-calendar";
import { BalanceCard } from "@/components/leave/balance-card";
import { DocumentButton, TransitionButton } from "@/components/leave/request-buttons";
import { useSearchParams } from "next/navigation";
import { useWorkspace } from "@/lib/workspace-context";
import { requestParam } from "@/lib/attention";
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
  LEAVE_STATUS_LABEL,
  LEAVE_STATUS_TONE,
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
 * My leave — both balances, the submission form, and my own request history.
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

/** Spelled out rather than CSS-capitalised: "who's away" does not survive
 *  `text-transform: capitalize` intact. */
const VIEW_LABEL = { requests: "Requests", away: "Who's away" } as const;

interface ApiLeaveResponse {
  leave_year: number;
  balances: ApiLeaveBalance[];
  requests: ApiOwnLeaveRequest[];
}

export function MyLeave() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [data, setData] = useState<ApiLeaveResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** What the last submission was told, kept on the form until the next one. */
  const [notice, setNotice] = useState<{ tone: "error" | "info"; text: string; sessions: HeldSession[] } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Requests is the default: this page is where a staff member asks for leave
   *  and checks what happened to it. Who's away is for judging whether asking
   *  for a given week is realistic at all. */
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

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      setData(await api.get<ApiLeaveResponse>(OWN_LEAVE_PATH));
    } catch (err) {
      // A `401` or maintenance is answered by the sign-in and the maintenance screen.
      if (!answeredElsewhere(err)) setError(leaveErrorMessage(err, "Couldn't load your leave"));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // A link from the bell (`?request=<id>`) lands on that request: it is
  // scrolled to and highlighted. An id that isn't in the list leaves the page
  // as it is.
  const wanted = requestParam(`?${useSearchParams().toString()}`);
  const focusId = wanted && data?.requests.some((r) => r.id === wanted) ? wanted : null;
  useEffect(() => {
    if (!focusId || view !== "requests") return;
    // The phone list and the desktop table both render; scroll to the one on screen.
    const shown = Array.from(document.querySelectorAll<HTMLElement>(`[data-request-id="${focusId}"]`)).find(
      (el) => el.offsetParent !== null,
    );
    shown?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusId, view, data]);

  /** The upload is its own call, so a document that is refused (wrong type,
   *  too big) never costs the request that was already filed. */
  async function uploadDocument(id: string, file: File) {
    if (!api) return;
    const form = new FormData();
    form.append("file", file);
    await api.post(`${OWN_LEAVE_PATH}/${id}/document`, form);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!api) return;
    setSubmitting(true);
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
          // "Attach" action in the history row to try again with.
          toast.error(
            leaveErrorMessage(err, "Request submitted, but the document didn't upload"),
          );
        }
      } else {
        toast.success("Leave request submitted.");
      }
      if (created.sessions_to_cover?.length) {
        setNotice({
          tone: "info",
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
        tone: "error",
        text: leaveErrorMessage(err, "Couldn't submit that request"),
        sessions: clashingSessions(err),
      });
    } finally {
      setSubmitting(false);
    }
  }

  /** Attach after the fact — file the leave at 6am, produce the document later. */
  async function handleAttachPicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const id = attachTo;
    e.target.value = "";
    setAttachTo(null);
    if (!file || !id) return;
    setBusyId(id);
    try {
      await uploadDocument(id, file);
      toast.success("Supporting Document attached.");
      await load();
    } catch (err) {
      toast.error(leaveErrorMessage(err, "Couldn't attach that document"));
    } finally {
      setBusyId(null);
    }
  }

  async function openDocument(id: string) {
    if (!api) return;
    try {
      await openSignedUrl(api, `${OWN_LEAVE_PATH}/${id}/document`);
    } catch (err) {
      toast.error(leaveErrorMessage(err, "Couldn't open that document"));
    }
  }

  async function handleTransition(id: string, action: "withdraw" | "cancel") {
    if (!api) return;
    setBusyId(id);
    try {
      await api.post(`${OWN_LEAVE_PATH}/${id}/${action}`);
      toast.success(action === "withdraw" ? "Request withdrawn." : "Leave cancelled.");
      await load();
    } catch (err) {
      toast.error(leaveErrorMessage(err, "Couldn't update that request"));
    } finally {
      setBusyId(null);
    }
  }

  // "Not started" mirrors the backend rule: a cancel is only offered for leave
  // that begins after today. The server refuses it either way.
  const notStarted = (r: ApiOwnLeaveRequest) => r.start_date > todayIso(timezone);
  const canTransition = (r: ApiOwnLeaveRequest) =>
    r.status === "pending" || (r.status === "approved" && notStarted(r));

  return (
    <div>
      <PageHeader title="My leave" />

      {/* A failed re-read keeps the balances and requests already shown, and says so. */}
      {error && data && (
        <div className="mb-4 rounded-lg border border-error/30 bg-error/5 p-3 text-xs text-error">
          {error}
        </div>
      )}

      <div className="mb-4 flex justify-end">
        <div className="grid w-full grid-cols-2 items-center rounded-md border border-border bg-paper p-0.5 sm:inline-flex sm:w-auto">
          {(["requests", "away"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={`h-9 rounded px-3 text-xs font-medium transition-colors sm:h-7 ${
                view === v ? "bg-card text-ink shadow-soft" : "text-muted hover:text-ink"
              }`}
            >
              {VIEW_LABEL[v]}
            </button>
          ))}
        </div>
      </div>

      {/* The studio's absences. Colleagues' rows arrive with no type or reason
          on them — the backend never sends those to an instructor. */}
      {view === "away" ? (
        <LeaveCalendar />
      ) : loading ? (
        <div className="flex items-center justify-center py-16 text-muted">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : !data ? (
        error ? (
          <div className="rounded-xl border border-border bg-card shadow-soft">
            <LoadFailure what="your leave" onRetry={load} />
          </div>
        ) : null
      ) : (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-3">
            {data.balances.map((b) => (
              <BalanceCard key={b.type} balance={b} />
            ))}
          </div>

          <form
            onSubmit={handleSubmit}
            className="mb-6 space-y-4 rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6"
          >
            <h2 className="text-base font-semibold text-ink">Request leave</h2>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="leave-type">Type</Label>
                <Select
                  id="leave-type"
                  value={type}
                  onChange={(e) => setType(e.target.value as LeaveType)}
                >
                  <option value="annual">Annual</option>
                  <option value="medical">Medical</option>
                  <option value="study">Study</option>
                </Select>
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
                <Select
                  id="leave-half"
                  value={halfDay}
                  onChange={(e) => setHalfDay(e.target.value as HalfDay)}
                >
                  <option value="none">Full day (1 day)</option>
                  <option value="morning">Morning only, until 1pm (0.5 days)</option>
                  <option value="afternoon">Afternoon only, from 1pm (0.5 days)</option>
                </Select>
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
                placeholder="Why you need these days — the admin sees this when deciding."
              />
            </div>

            {/* Medical and study only — annual leave has nothing to evidence.
                Optional: file the request now and attach the document later. */}
            {type !== "annual" && (
              <div className="space-y-1.5">
                <Label htmlFor="leave-document">Supporting Document (optional)</Label>
                <Input
                  id="leave-document"
                  ref={documentInput}
                  type="file"
                  accept={DOCUMENT_ACCEPT}
                  className="h-auto py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-warm file:px-2.5 file:py-1 file:text-xs file:text-ink"
                />
                <p className="text-xs text-muted">
                  JPG, PNG or PDF, up to 5MB. Only admins can open it. You can attach one later
                  from the list below.
                </p>
              </div>
            )}

            {notice && (
              <div
                role={notice.tone === "error" ? "alert" : "status"}
                className={cn(
                  "rounded-lg border p-3 text-sm",
                  notice.tone === "error"
                    ? "border-error/30 bg-error/5 text-error"
                    : "border-warning/30 bg-warning/5 text-ink",
                )}
              >
                <p className="break-words">{notice.text}</p>
                {notice.sessions.length > 0 && (
                  <ul className="mt-2 list-disc space-y-1 pl-5">
                    {notice.sessions.map((s) => (
                      <li key={s.id} className="break-words">
                        {heldSessionLine(timezone, s)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                className="w-full sm:w-auto"
                disabled={submitting || !startDate || !reason.trim()}
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> Submitting…
                  </>
                ) : (
                  <>
                    <Send className="h-4 w-4" /> Submit request
                  </>
                )}
              </Button>
            </div>
          </form>

          {data.requests.length === 0 ? (
            <EmptyState
              icon={CalendarOff}
              title="No leave requests yet"
              description="Requests you submit appear here with their status."
            />
          ) : (
            <div className="rounded-xl border border-border bg-card shadow-soft">
              {/* Below md each request is a stacked row: five columns don't fit a
                  phone, and a sideways-scrolling table hid the action off-screen. */}
              <ul className="divide-y divide-border md:hidden">
                {data.requests.map((r) => (
                  <li
                    key={r.id}
                    data-request-id={r.id}
                    className={cn("space-y-1.5 px-4 py-3 text-sm", focusId === r.id && "bg-accent/10")}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <span className="min-w-0 break-words text-ink">
                        {formatLeaveDayRange(r.start_date, r.end_date)}
                        {LEAVE_HALF_DAY_SUFFIX[r.half_day]}
                      </span>
                      <Badge tone={LEAVE_STATUS_TONE[r.status]}>
                        {LEAVE_STATUS_LABEL[r.status]}
                      </Badge>
                    </div>
                    <div className="text-xs text-muted">
                      {LEAVE_TYPE_LABEL[r.type]} · {r.days} {r.days === 1 ? "day" : "days"}
                    </div>
                    <p className="break-words text-xs text-muted">{r.reason}</p>
                    {r.decision_reason && (
                      <p className="break-words text-xs text-muted">Admin: {r.decision_reason}</p>
                    )}
                    {(supportingDocumentAction(r) || canTransition(r)) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        {supportingDocumentAction(r) ? (
                          <DocumentButton
                            request={r}
                            className="-ml-1 min-h-10 px-1"
                            onOpen={() => void openDocument(r.id)}
                            onAttach={() => {
                              setAttachTo(r.id);
                              attachInput.current?.click();
                            }}
                          />
                        ) : (
                          <span />
                        )}
                        {canTransition(r) && (
                          <TransitionButton
                            request={r}
                            busy={busyId === r.id}
                            className="h-10"
                            onClick={() =>
                              handleTransition(r.id, r.status === "pending" ? "withdraw" : "cancel")
                            }
                          />
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <table className="hidden w-full text-sm md:table">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted">
                    <th className="px-3 py-2.5 font-medium">Dates</th>
                    <th className="px-3 py-2.5 font-medium">Type</th>
                    <th className="px-3 py-2.5 font-medium">Days</th>
                    <th className="px-3 py-2.5 font-medium">Status</th>
                    <th className="px-3 py-2.5 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.requests.map((r) => (
                    <tr
                      key={r.id}
                      data-request-id={r.id}
                      className={cn("align-top hover:bg-warm/40", focusId === r.id && "bg-accent/10")}
                    >
                      <td className="px-3 py-2.5">
                        <span className="text-ink">
                          {formatLeaveDayRange(r.start_date, r.end_date)}
                          {LEAVE_HALF_DAY_SUFFIX[r.half_day]}
                        </span>
                        <p className="mt-0.5 max-w-xs truncate text-xs text-muted">{r.reason}</p>
                        {r.decision_reason && (
                          <p className="mt-0.5 max-w-xs text-xs text-muted">
                            Admin: {r.decision_reason}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-muted">
                        {LEAVE_TYPE_LABEL[r.type]}
                        <DocumentButton
                          request={r}
                          className="mt-0.5"
                          onOpen={() => void openDocument(r.id)}
                          onAttach={() => {
                            setAttachTo(r.id);
                            attachInput.current?.click();
                          }}
                        />
                      </td>
                      <td className="px-3 py-2.5 tabular-nums text-muted">{r.days}</td>
                      <td className="px-3 py-2.5">
                        <Badge tone={LEAVE_STATUS_TONE[r.status]}>
                          {LEAVE_STATUS_LABEL[r.status]}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {canTransition(r) ? (
                          <TransitionButton
                            request={r}
                            busy={busyId === r.id}
                            onClick={() =>
                              handleTransition(r.id, r.status === "pending" ? "withdraw" : "cancel")
                            }
                          />
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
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
