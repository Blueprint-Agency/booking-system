"use client";
import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button, Dialog, DialogFooter, Input, Label, LoadFailure } from "@/components/ui";
import { answeredElsewhere } from "@/lib/failed-read";
import { LATEST_DATE, todayIso } from "@/lib/formatters";
import { atLocalTime } from "@/lib/local-day";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ApiError } from "@/lib/api";
import { refusalMessage } from "@/lib/refusal-message";
import { useWorkspace } from "@/lib/workspace-context";
import {
  fetchActiveInstructors,
  fetchActiveRooms,
  fetchInstructorRooms,
  type CatalogInstructor,
  type CatalogRoom,
} from "@/lib/catalog";
import type { StaffRole } from "@/lib/class-seats";
import { scheduleErrorMessage, type Slot } from "@/lib/schedule";
import { withClashConfirm } from "@/lib/time-clash";
import { PAY_OPTIONAL_HINT, payOrNull } from "@/lib/pay";
import {
  InstructorOption,
  useInstructorsOnLeave,
} from "@/components/schedule/instructor-leave";
import {
  type ApiPtRequest,
  ptInitialInstructor,
  ptNoteOrNull,
  ptOffProposal,
  ptScheduleProblem,
  ptSlotEnd,
  ptSlotStart,
  ptSlotTime,
} from "@/lib/pt-requests";
import { ScheduleNoteField } from "@/components/pt-requests/schedule-note-field";

// Codes only this dialog raises. A room or instructor clash is NOT here — it
// arrives as `schedule_conflict` carrying the specific sentence, which
// `scheduleErrorMessage` passes through.
const SCHEDULE_ERROR: Record<string, string> = {
  not_pending: "This request is no longer pending.",
  partner_account_required:
    "The partner needs a member account before this can be scheduled.",
  pt_request_bound_to_other_instructor:
    "This member's package is bound to another instructor. Ask an admin to schedule it.",
};

/** What scheduling needs of a request: the Admin's queue row and the Instructor's both carry it. */
export type SchedulableRequest = Pick<
  ApiPtRequest,
  "id" | "session_type" | "slots" | "location" | "co_client" | "bound_instructor"
>;

const PARTNER_LINK_ERROR: Record<string, string> = {
  partner_client_not_found: "No active customer account was found for that email.",
  partner_cannot_be_requester: "The requester cannot also be the partner.",
  partner_not_active: "That partner account is not active.",
  partner_already_linked: "This request already has a linked partner.",
  pt_request_not_pending: "This request is no longer pending.",
  not_a_2on1_request: "Only 2-on-1 requests can have a linked partner.",
};

function apiErrorCode(e: unknown): string {
  return e instanceof ApiError &&
    e.body &&
    typeof e.body === "object" &&
    "error" in e.body
    ? String((e.body as { error: unknown }).error)
    : "";
}

/**
 * Schedule a pending PT request. An Admin picks who runs it and may price it;
 * an Instructor runs it themselves and leaves pay to an admin, and has no
 * partner-linking route, so those fields are not drawn for them.
 */
export function ScheduleFromRequestDialog({
  role = "admin",
  request,
  slot,
  onScheduled,
  onRequestUpdated,
  onClose,
}: {
  role?: StaffRole;
  request: SchedulableRequest;
  /** Slot picked off the timetable grid; overrides the request's own proposal. */
  slot?: Slot;
  onScheduled: () => void;
  onRequestUpdated?: (request: ApiPtRequest) => void;
  onClose: () => void;
}) {
  const { api, accessibleLocations, currentStaff } = useWorkspace();
  const timezone = useStudioZone();
  const isAdmin = role === "admin";
  const [linkedRequest, setLinkedRequest] = useState<ApiPtRequest | null>(null);
  const currentRequest = linkedRequest ?? request;

  const first = request.slots[0];
  const [date, setDate] = useState(slot?.date ?? first?.proposed_date ?? todayIso(timezone));
  const [startTime, setStartTime] = useState(
    slot?.start ?? (first ? ptSlotStart(first) : "09:00"),
  );
  const [endTime, setEndTime] = useState(
    slot?.end ?? (first ? ptSlotEnd(first) : "10:00"),
  );
  const [opened] = useState({ date, startTime, endTime });

  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);
  const [rooms, setRooms] = useState<CatalogRoom[]>([]);
  const [refLoading, setRefLoading] = useState(true);
  // The instructors or rooms could not be read. The form then cannot tell who is
  // active, so it says so rather than calling the bound coach inactive.
  const [refFailed, setRefFailed] = useState(false);
  const [refAttempt, setRefAttempt] = useState(0);

  const [instructorId, setInstructorId] = useState("");
  const [locationId, setLocationId] = useState(request.location.id);
  const [roomId, setRoomId] = useState("");
  const [instructorPay, setInstructorPay] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [partnerEmail, setPartnerEmail] = useState(request.co_client?.email ?? "");
  const [partnerLinking, setPartnerLinking] = useState(false);
  const [partnerLinkError, setPartnerLinkError] = useState<string | null>(null);
  const onLeave = useInstructorsOnLeave(isAdmin ? date : "");
  const [note, setNote] = useState("");
  const offProposal = ptOffProposal(currentRequest.slots, date, startTime, endTime);

  // Partner must be a member before a 2on1 can be scheduled (BE enforces too).
  const partnerBlocked =
    currentRequest.session_type === "2on1" && !currentRequest.co_client?.clientId;

  useEffect(() => {
    setLinkedRequest(null);
    setPartnerEmail(request.co_client?.email ?? "");
    setPartnerLinkError(null);
  }, [request.id, request.co_client?.email]);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    setRefLoading(true);
    setRefFailed(false);
    void (async () => {
      try {
        if (!isAdmin) {
          // An Instructor runs the session themselves; the route ignores anyone else.
          const rm = await fetchInstructorRooms(api);
          if (cancelled) return;
          setRooms(rm);
          setInstructorId(currentStaff?.id ?? "");
          return;
        }
        const [ins, rm] = await Promise.all([
          fetchActiveInstructors(api),
          fetchActiveRooms(api),
        ]);
        if (cancelled) return;
        setInstructors(ins);
        setRooms(rm);
        // A bound package's session goes to its Bound Instructor unless the
        // admin says otherwise — so pre-select them and leave the picker open.
        // With nobody bound it starts empty and the admin picks.
        //
        // Set for THIS request rather than only when the field is still empty:
        // the dialog stays mounted across a change of request (the timetable
        // picker, and the partner-link flow), and a sticky `prev` would carry
        // the last request's instructor into the next one.
        //
        // A bound coach who has been archived is NOT pre-selected and NOT
        // quietly replaced by the first name on the roster: the admin is told
        // the binding is stale and picks deliberately.
        const boundId = request.bound_instructor?.id;
        setInstructorId(ptInitialInstructor(boundId ? { id: boundId } : null, ins));
      } catch (e) {
        if (!cancelled && !answeredElsewhere(e)) setRefFailed(true);
      } finally {
        if (!cancelled) setRefLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, isAdmin, currentStaff?.id, request.id, request.bound_instructor?.id, refAttempt]);

  const activeLocations = useMemo(
    () => accessibleLocations.filter((l) => !l.archivedAt),
    [accessibleLocations],
  );
  // A package can outlive the coach it was sold with: the
  // binding stays and shows as stale until an admin rebinds it.
  const boundInstructorArchived = Boolean(
    isAdmin &&
      !refLoading &&
      !refFailed &&
      currentRequest.bound_instructor &&
      !instructors.some((i) => i.id === currentRequest.bound_instructor!.id),
  );
  const roomsForLocation = useMemo(
    () => rooms.filter((r) => r.location_id === locationId),
    [rooms, locationId],
  );
  useEffect(() => {
    if (!roomsForLocation.some((r) => r.id === roomId)) {
      setRoomId(roomsForLocation[0]?.id ?? "");
    }
  }, [roomsForLocation, roomId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!api || partnerBlocked || saving) return;
    const problem = ptScheduleProblem({ instructorId, locationId, roomId }, role);
    if (problem) {
      setErr(problem);
      return;
    }
    // Wall times at the studio, whatever zone this browser is in.
    const startsAt = atLocalTime(timezone, date, startTime);
    const endsAt = atLocalTime(timezone, date, endTime);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      setErr("Pick a valid date and time.");
      return;
    }
    if (endsAt <= startsAt) {
      setErr("End time must be after start time.");
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      // A member booked elsewhere at this time is asked about first.
      const placeAndTime = {
        location_id: locationId,
        room_id: roomId,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        // Only with a time the member did not propose: a note typed and then
        // left behind by picking one of their slots is not sent.
        note: offProposal ? ptNoteOrNull(note) : null,
      };
      await withClashConfirm("session", timezone, (extra) =>
        isAdmin
          ? api.post(`/portal/admin/pt-sessions/${currentRequest.id}/schedule`, {
              ...placeAndTime,
              instructor_id: instructorId,
              instructor_pay_sgd: payOrNull(instructorPay),
              ...extra,
            })
          : api.post(`/portal/instructor/pt-requests/${currentRequest.id}/schedule`, {
              ...placeAndTime,
              ...extra,
            }),
      );
      onScheduled();
    } catch (e) {
      const code = apiErrorCode(e);
      setErr(
        SCHEDULE_ERROR[code] ??
          scheduleErrorMessage(e, "Couldn't schedule the session", timezone),
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleLinkPartner() {
    if (!api || partnerLinking) return;
    const email = partnerEmail.trim();
    if (!email) {
      setPartnerLinkError("Enter the partner's account email.");
      return;
    }
    setPartnerLinking(true);
    setPartnerLinkError(null);
    try {
      const res = await api.post<{ pt_request: ApiPtRequest | null }>(
        `/portal/admin/pt-sessions/${currentRequest.id}/link-partner`,
        { email },
      );
      if (res.pt_request) {
        setLinkedRequest(res.pt_request);
        onRequestUpdated?.(res.pt_request);
      }
    } catch (e) {
      const code = apiErrorCode(e);
      setPartnerLinkError(PARTNER_LINK_ERROR[code] ?? refusalMessage(e, "Couldn't link the partner."));
    } finally {
      setPartnerLinking(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Schedule PT session"
      // A proposed slot is picked with a button, which the dialog can't see change these.
      dirty={date !== opened.date || startTime !== opened.startTime || endTime !== opened.endTime ? true : undefined}
      busy={saving || partnerLinking}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        {partnerBlocked && (
          <div className="space-y-3 rounded-md border border-warning/30 bg-warning/10 p-3 text-xs text-warning-ink">
            <p>
              Partner ({currentRequest.co_client?.name ?? currentRequest.co_client?.email ?? "—"}) is
              not linked to a member account yet.
              {!isAdmin && " Ask an admin to link their account before this can be scheduled."}
            </p>
            {isAdmin && (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                type="email"
                value={partnerEmail}
                onChange={(e) => setPartnerEmail(e.target.value)}
                placeholder="partner@email.com"
              />
              <Button type="button" onClick={handleLinkPartner} disabled={partnerLinking}>
                {partnerLinking && <Loader2 className="h-4 w-4 animate-spin" />}
                {partnerLinking ? "Linking…" : "Link partner"}
              </Button>
            </div>
            )}
            {partnerLinkError && <p className="text-error">{partnerLinkError}</p>}
          </div>
        )}
        {currentRequest.slots.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted">Proposed slots:</span>
            {currentRequest.slots.map((s, i) => (
              <button
                key={i}
                type="button"
                onClick={() => {
                  setDate(s.proposed_date);
                  setStartTime(ptSlotStart(s));
                  setEndTime(ptSlotEnd(s));
                }}
                className="min-h-9 rounded-full border border-border bg-card px-2.5 py-1 text-xs hover:border-accent/40 sm:min-h-0"
              >
                {s.proposed_date} · {ptSlotTime(s)}
              </button>
            ))}
          </div>
        )}
        {/* One column on a phone: two date/time inputs side by side in a
            dialog that narrow clip their own values. */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Date</Label>
            <Input
              type="date"
              min={todayIso(timezone)}
              max={LATEST_DATE}
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Session type</Label>
            <div className="rounded-md border border-border bg-paper px-3 py-2 text-sm text-muted">
              {currentRequest.session_type === "1on1" ? "1-on-1" : "2-on-1"}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Start time</Label>
            <Input
              type="time"
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>End time</Label>
            <Input
              type="time"
              value={endTime}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </div>
          {isAdmin && (
          <>
          <div className="space-y-1.5">
            <Label htmlFor="pt-instructor">Instructor</Label>
            <select
              id="pt-instructor"
              value={instructorId}
              disabled={refLoading}
              aria-required
              onChange={(e) => {
                setInstructorId(e.target.value);
                setErr(null);
              }}
              className="h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm disabled:opacity-50"
            >
              <option value="">Select…</option>
              {instructors.map((i) => (
                <InstructorOption
                  key={i.id}
                  instructor={i}
                  onLeave={onLeave}
                  startTime={startTime}
                />
              ))}
            </select>
            {currentRequest.bound_instructor && (
              <p
                className={`text-xs ${boundInstructorArchived ? "text-warning-ink" : "text-muted"}`}
              >
                This package is bound to {currentRequest.bound_instructor.name}.
                {refFailed
                  ? " Couldn't check whether they're still an active instructor."
                  : boundInstructorArchived
                  ? " They're no longer an active instructor — pick who runs this session, or rebind the package on the member's profile."
                  : instructorId !== currentRequest.bound_instructor.id
                    ? " You're overriding that for this session only."
                    : ""}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pt-instructor-pay">Instructor pay (S$) · optional</Label>
            <Input
              id="pt-instructor-pay"
              type="number"
              min={0}
              step="0.01"
              inputMode="decimal"
              value={instructorPay}
              onChange={(e) => setInstructorPay(e.target.value)}
              aria-describedby="pt-instructor-pay-hint"
            />
            <p id="pt-instructor-pay-hint" className="text-xs text-muted">
              {PAY_OPTIONAL_HINT}
            </p>
          </div>
          </>
          )}
          <div className="space-y-1.5">
            <Label>Location</Label>
            <select
              value={locationId}
              onChange={(e) => setLocationId(e.target.value)}
              className="h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
            >
              <option value="">Select…</option>
              {activeLocations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label>Room</Label>
            <select
              value={roomId}
              disabled={refLoading || !locationId}
              onChange={(e) => setRoomId(e.target.value)}
              className="h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm disabled:opacity-50"
            >
              <option value="">{locationId ? "Select room…" : "Pick a location first"}</option>
              {roomsForLocation.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {refFailed && (
          <LoadFailure
            what={isAdmin ? "the instructors and rooms" : "the rooms"}
            className="py-3"
            onRetry={() => setRefAttempt((n) => n + 1)}
          />
        )}
        {offProposal && (
          <ScheduleNoteField id="pt-schedule-note" value={note} onChange={setNote} disabled={saving} />
        )}
        {err && (
          <p role="alert" className="rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
            {err}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving || partnerLinking}>
            Cancel
          </Button>
          <Button type="submit" disabled={partnerBlocked || saving || refLoading || refFailed}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {saving ? "Scheduling…" : "Schedule session"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
