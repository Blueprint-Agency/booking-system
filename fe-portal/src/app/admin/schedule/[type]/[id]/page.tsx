"use client";
import { use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@/components/ui/link";
import { redirect } from "next/navigation";
import { Ban, Loader2, Save } from "lucide-react";
import { Badge, Button, Dialog, DialogFooter, Input, Label, LoadFailure, namedOptions, SelectMenu, FormActions } from "@/components/ui";
import { answeredElsewhere } from "@/lib/failed-read";
import { LocationRoomFields } from "@/components/schedule/location-room-fields";
import { SeriesPanel } from "@/components/schedule/series-panel";
import { ClassRoster, SeatStats, Stat } from "@/components/schedule/class-roster";
import { CancelClassDialog } from "@/components/schedule/cancel-class-dialog";
import { WaitlistPanel } from "@/components/schedule/waitlist-panel";
import { CapacityFields } from "@/components/schedule/capacity-fields";
import { capacityProblem } from "@/lib/capacity";
import { PackageRuleField } from "@/components/schedule/package-rule-field";
import {
  EDIT_RULE_HINT,
  packageRuleProblem,
  ruleSentence,
  wouldCancelCopy,
  type PackageRuleDraft,
} from "@/lib/package-rule";
import { classDraft, classPatch, draftEdited, startedClassDraft, type ClassDraft } from "@/lib/class-draft";
import { payProblem, rosterEdit } from "@/lib/pay";
import { PayInput } from "@/components/schedule/pay-input";
import { bookingsToCancel, offersAddMember, placesTaken } from "@/lib/class-seats";
import { useClassDetail } from "@/lib/use-class-detail";
import { roomEntered, sameValue } from "@/lib/unsaved-changes";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";
import { useWaitlistsOn } from "@/lib/use-waitlists-on";
import {
  SupportingInstructorsField,
  type SupportingRow,
} from "@/components/schedule/supporting-instructors-field";
import {
  instructorOption,
  useInstructorsOnLeave,
} from "@/components/schedule/instructor-leave";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError, type Api } from "@/lib/api";
import { computeEventState } from "@/lib/event-state";
import { LATEST_DATE, formatDate, formatTime, formatDateTime } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { END_BEFORE_START, sessionTimes } from "@/lib/session-times";
import { localClock } from "@/lib/studio-time";
import { useStudioZone } from "@/components/brand/brand-provider";
import {
  cancelCorporateSession,
  fetchClassDetail,
  fetchCorporatePackageBrief,
  fetchCorporateSession,
  fetchPtDetail,
  patchClass,
  patchCorporateSession,
  patchPtSession,
  previewClassRule,
  changedTimes,
  scheduleErrorMessage,
  type ClassPatch,
  type ScheduleClassDetail,
  type ScheduleCorporatePackageBrief,
  type ScheduleCorporateSession,
  type SchedulePtDetail,
} from "@/lib/schedule";
import {
  canCancelSession,
  cancelSession,
  isManual,
  ptCancelConfirm,
  seatLimit,
  sessionActionErrorMessage,
} from "@/lib/pt-manual";
import { CancelPtDialog } from "@/components/pt-requests/cancel-pt-dialog";
import {
  DetailField,
  DifficultyBadge,
  DetailFrame,
  DetailHeader,
  DetailSection,
  ErrorDetail,
  LoadingDetail,
  StateBadge,
  type DetailBack,
} from "@/components/schedule/event-detail";
import { DeskLink } from "@/components/check-in/desk-link";
import { PtSessionMembers } from "@/components/schedule/pt-session-members";
import { SessionHeader, SessionTabs } from "@/components/schedule/session-tabs";
import {
  fetchActiveClassTypes,
  fetchActiveInstructors,
  fetchActiveRooms,
  type CatalogClassType,
  type CatalogInstructor,
  type CatalogRoom,
} from "@/lib/catalog";
import type { Capacity } from "@/types";

const BACK: DetailBack = { href: "/admin/schedule", label: "Back to Schedule" };

export default function SessionDetailPage({
  params,
}: {
  params: Promise<{ type: string; id: string }>;
}) {
  const { type, id } = use(params);

  // A workshop's page on the timetable is its editor.
  if (type === "workshop") redirect(`/admin/schedule/workshop/${id}/edit`);
  if (type === "class") return <ClassDetail id={id} />;
  if (type === "pt") return <PtDetail id={id} />;
  if (type === "corporate") return <CorporateDetail id={id} />;
  return <ErrorDetail back={BACK} kind="Unknown" message="Unknown session type." />;
}

/* ------------------------------- Class ------------------------------- */

/** What the Edit class form's pickers list. */
const readFormOptions = async (api: Api) => {
  const [instructors, classTypes, rooms] = await Promise.all([
    fetchActiveInstructors(api),
    fetchActiveClassTypes(api),
    fetchActiveRooms(api),
  ]);
  return { instructors, classTypes, rooms };
};

const classError = (err: unknown) => detailError(err, "Class not found.");

function ClassDetail({ id }: { id: string }) {
  const timezone = useStudioZone();
  const [cancelOpen, setCancelOpen] = useState(false);
  /** The edit form holds something not saved: its tab says so from the others. */
  const [edited, setEdited] = useState(false);
  const {
    data,
    alongside: options,
    firstLoad,
    error,
    changed,
  } = useClassDetail({ id, read: fetchClassDetail, readAlongside: readFormOptions, describeError: classError });

  if (firstLoad) return <LoadingDetail back={BACK} label="class" />;
  if (error || !data || !options) return <ErrorDetail back={BACK} kind="Class" message={error ?? "Class not found."} />;

  const state = computeEventState({
    startsAt: data.starts_at,
    endsAt: data.ends_at,
    lifecycle: data.lifecycle,
  });
  return (
    <DetailFrame back={BACK}>
      <SessionHeader
        title={data.class_type?.name ?? "Class"}
        state={state}
        session={data}
        places={placesTaken(data)}
        action={
          data.lifecycle === "active" && (
            <DeskLink
              role="admin"
              session={`class:${data.id}`}
              startsAt={data.starts_at}
              locationId={data.location?.id ?? null}
            />
          )
        }
      />

      <CancelClassDialog
        role="admin"
        target={
          cancelOpen
            ? {
                id: data.id,
                label: data.class_type?.name ?? "Class",
                startsAt: data.starts_at,
                bookedCount: bookingsToCancel(data.attendance.totals),
                waitingCount: data.waiting,
              }
            : null
        }
        onClose={() => setCancelOpen(false)}
        onCancelled={async () => {
          setCancelOpen(false);
          await changed();
        }}
      />

      <SessionTabs
        label="This class"
        tabs={[
          {
            value: "roster",
            label: "Roster",
            panel: (
              <ClassRoster
                role="admin"
                data={data}
                canAdd={offersAddMember({ kind: "class", cancelled: data.lifecycle === "cancelled", managesRosters: true })}
                onChanged={changed}
              />
            ),
          },
          {
            value: "waitlist",
            label: `Waitlist (${data.waitlist.length})`,
            panel: (
              <WaitlistPanel
                role="admin"
                classId={data.id}
                data={data}
                canAct={state === "scheduled"}
                onChanged={changed}
                noLineHint={
                  state === "scheduled"
                    ? "set a Waitlist size under Capacity in Class details to let members queue once it's full."
                    : undefined
                }
              />
            ),
          },
          {
            value: "details",
            label: edited ? "Class details, not saved" : "Class details",
            panel: (
              <>
                <DetailSection>
                  <DetailField label="Status">
                    <StateBadge state={state} />
                  </DetailField>
                  <DetailField label="Date" value={formatDate(timezone, data.starts_at)} />
                  <DetailField
                    label="Time"
                    value={`${formatTime(timezone, data.starts_at)} – ${formatTime(timezone, data.ends_at)}`}
                  />
                  <DetailField label="Location" value={data.location?.name ?? "—"} />
                  <DetailField label="Room" value={data.room?.name ?? "—"} />
                  <DetailField label="Difficulty">
                    <DifficultyBadge difficulty={data.difficulty} />
                  </DetailField>
                  <DetailField
                    label="Scheduled by"
                    value={data.scheduled_by?.name ?? "—"}
                    sub={`on ${formatDateTime(timezone, data.created_at)}`}
                  />
                  <DetailField label="Accepts" value={ruleSentence(data.package_rule)} />
                </DetailSection>

                {data.series_id && (
                  <SeriesPanel
                    seriesId={data.series_id}
                    classDate={localDay(timezone, data.starts_at)}
                    onChanged={changed}
                  />
                )}

                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <SeatStats seats={data} />
                  <Stat label="Credit cost" value={`${data.credit_cost} credit${data.credit_cost === 1 ? "" : "s"}`} />
                </div>
                <ClassEditor
                  data={data}
                  instructors={options.instructors}
                  classTypes={options.classTypes}
                  rooms={options.rooms}
                  onSaved={changed}
                  onEdited={setEdited}
                  // An ended class can't be cancelled, as on the instructor's class page.
                  onCancelClass={data.lifecycle === "active" && state !== "completed" ? () => setCancelOpen(true) : undefined}
                />
              </>
            ),
          },
        ]}
      />
    </DetailFrame>
  );
}

function ClassEditor({
  data,
  instructors,
  classTypes,
  rooms,
  onSaved,
  onEdited,
  onCancelClass,
}: {
  data: ScheduleClassDetail;
  instructors: CatalogInstructor[];
  classTypes: CatalogClassType[];
  rooms: CatalogRoom[];
  onSaved: () => void | Promise<void>;
  /** Whether the form holds something not saved. */
  onEdited: (edited: boolean) => void;
  /** Opens the whole-class cancel — omitted once it is no longer active. */
  onCancelClass?: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const disabled = data.lifecycle === "cancelled";
  const state = computeEventState({ startsAt: data.starts_at, endsAt: data.ends_at, lifecycle: data.lifecycle });
  // Once it starts, only who taught it can still be put right.
  const started = state === "ongoing" || state === "completed";

  // The class the form was last filled from. A save compares against this, not
  // the newest read, so it sends only what was edited here.
  const [filledFrom, setFilledFrom] = useState(data);
  const [initial] = useState(() => classDraft(timezone, data));
  const [classTypeId, setClassTypeId] = useState(initial.classTypeId);
  const [mainInstructorId, setMainInstructorId] = useState(initial.mainInstructorId);
  const [mainPay, setMainPay] = useState(initial.mainPay);
  const [supporting, setSupporting] = useState<SupportingRow[]>(initial.supporting);
  const [locationId, setLocationId] = useState(initial.locationId);
  const [roomId, setRoomId] = useState(initial.roomId);
  const [date, setDate] = useState(initial.date);
  const [startTime, setStartTime] = useState(initial.startTime);
  const [endTime, setEndTime] = useState(initial.endTime);
  const [capacity, setCapacity] = useState<Capacity>(initial.capacity);
  const [packageRule, setPackageRule] = useState<PackageRuleDraft>(initial.packageRule);
  const entered = useMemo<ClassDraft>(
    () => ({
      classTypeId,
      mainInstructorId,
      mainPay,
      supporting,
      locationId,
      roomId,
      date,
      startTime,
      endTime,
      capacity,
      packageRule,
    }),
    [
      classTypeId,
      mainInstructorId,
      mainPay,
      supporting,
      locationId,
      roomId,
      date,
      startTime,
      endTime,
      capacity,
      packageRule,
    ],
  );
  /** What the form shows and saves: as entered, until the class starts and locks most of it. */
  const typed = useMemo(
    () => (started ? startedClassDraft(timezone, entered, filledFrom) : entered),
    [started, timezone, entered, filledFrom],
  );
  const locked = disabled || started;
  const mainPayLocked = started && typed.mainInstructorId === (filledFrom.main_instructor_id ?? "");
  const incomplete = !typed.classTypeId || !typed.mainInstructorId || !typed.locationId || !typed.roomId;
  const cannotSave = started ? !typed.mainInstructorId || !draftEdited(timezone, typed, filledFrom) : incomplete;
  const storedPlace = { locationId: filledFrom.location?.id ?? "", roomId: filledFrom.room?.id ?? "" };
  const edited = { ...typed, roomId: roomEntered(typed.roomId, storedPlace, rooms) };
  const dirty = !disabled && draftEdited(timezone, edited, filledFrom);
  const unsaved = useUnsavedChanges(dirty);
  useEffect(() => onEdited(dirty), [dirty, onEdited]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // A rule change that cancels bookings waits here for the admin's say-so.
  const [confirmCancel, setConfirmCancel] = useState<{ count: number; patch: ClassPatch } | null>(null);
  // Who taught a class that has started is a fact, whatever their leave says.
  const onLeave = useInstructorsOnLeave(started ? "" : date);
  const waitlistsOn = useWaitlistsOn("admin");

  // Re-fill when the class is read again — unless staff are part way through an
  // edit, which stays as typed. A save of their own is always read back.
  const justSaved = useRef(false);
  useEffect(() => {
    if (data === filledFrom) return;
    if (!justSaved.current && draftEdited(timezone, typed, filledFrom)) return;
    justSaved.current = false;
    const next = classDraft(timezone, data);
    setFilledFrom(data);
    setCapacity(next.capacity);
    setClassTypeId(next.classTypeId);
    setMainInstructorId(next.mainInstructorId);
    setMainPay(next.mainPay);
    setSupporting(next.supporting);
    setLocationId(next.locationId);
    setRoomId(next.roomId);
    setDate(next.date);
    setStartTime(next.startTime);
    setEndTime(next.endTime);
    setPackageRule(next.packageRule);
  }, [data, filledFrom, typed, timezone]);

  async function save(classId: string, patch: ClassPatch) {
    if (!api) return;
    await patchClass(api, classId, patch);
    justSaved.current = true;
    await onSaved();
  }

  async function handleSave() {
    if (!api || cannotSave) return;
    const badPay = payProblem([typed.mainPay, ...typed.supporting.map((s) => s.pay)]);
    if (badPay) {
      setErr(badPay);
      return;
    }
    // A started class sends its instructors alone, so nothing else is judged.
    if (!started) {
      if (!date || !startTime || !endTime) return;
      if (!sessionTimes(timezone, { date, startTime, endTime }, filledFrom)) {
        setErr(END_BEFORE_START);
        return;
      }
      const problem = capacityProblem(capacity) ?? packageRuleProblem(packageRule);
      if (problem) {
        setErr(problem);
        return;
      }
    }
    const patch = classPatch(timezone, typed, filledFrom);
    setSaving(true);
    setErr(null);
    try {
      if (patch.package_rule) {
        // Count what the new rule would cancel first; ask before cancelling anyone.
        const count = await previewClassRule(api, data.id, patch.package_rule);
        if (count > 0) {
          setConfirmCancel({ count, patch });
          return;
        }
      }
      await save(data.id, patch);
    } catch (e) {
      setErr(scheduleErrorMessage(e, "Save failed", timezone));
    } finally {
      setSaving(false);
    }
  }

  /** The confirmed save of a rule change that cancels bookings. */
  async function handleConfirmedSave() {
    if (!api || !confirmCancel) return;
    const { patch } = confirmCancel;
    setConfirmCancel(null);
    setSaving(true);
    setErr(null);
    try {
      await save(data.id, patch);
    } catch (e) {
      setErr(scheduleErrorMessage(e, "Save failed", timezone));
    } finally {
      setSaving(false);
    }
  }

  const cancelCopy = confirmCancel ? wouldCancelCopy(confirmCancel.count) : null;
  const cancelButton = onCancelClass && (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onCancelClass}
      disabled={saving}
      className="text-error hover:text-error"
    >
      <Ban className="h-4 w-4" />
      Cancel class
    </Button>
  );

  return (
    <section
      id="edit-class"
      className="mt-6 scroll-mt-6 rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5"
    >
      <h2 className="mb-4 text-base font-semibold text-ink">Edit class</h2>
      {started && (
        <p className="-mt-2 mb-4 text-sm text-muted">
          This class has {state === "completed" ? "ended" : "started"}, so only who taught it can be changed. Pay goes to
          whoever you pick: check the amount beside them before you save. To change the pay of someone already on the
          class, use Finance.
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="cls-type">Class type</Label>
          <SelectMenu
            id="cls-type"
            value={typed.classTypeId}
            disabled={locked || saving}
            onChange={setClassTypeId}
            options={namedOptions(classTypes)}
          />
        </div>
        {/* Empty right column on a wide screen; a blank gap on a phone. */}
        <div className="hidden sm:block" />
        <div className="space-y-1.5">
          <Label htmlFor="cls-main-ins">Main instructor</Label>
          <SelectMenu
            id="cls-main-ins"
            value={mainInstructorId}
            disabled={disabled || saving}
            onChange={setMainInstructorId}
            options={instructors.map((i) => instructorOption(i, onLeave, startTime))}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cls-main-pay">Main instructor pay (S$)</Label>
          <PayInput
            id="cls-main-pay"
            placeholder="Optional"
            value={typed.mainPay}
            disabled={disabled || saving || mainPayLocked}
            onChange={setMainPay}
          />
        </div>
        <SupportingInstructorsField
          instructors={instructors}
          mainInstructorId={mainInstructorId}
          value={typed.supporting}
          onChange={setSupporting}
          onLeave={onLeave}
          startTime={typed.startTime}
          disabled={disabled}
          saving={saving}
          payLockedFor={started ? filledFrom.supporting_instructors.map((s) => s.id) : []}
        />
        <LocationRoomFields
          idPrefix="cls"
          rooms={rooms}
          locationId={typed.locationId}
          roomId={typed.roomId}
          onLocationChange={setLocationId}
          onRoomChange={setRoomId}
          disabled={locked || saving}
        />
        <div className="space-y-1.5">
          <Label htmlFor="cls-d">Date</Label>
          <Input
            id="cls-d"
            type="date"
            max={LATEST_DATE}
            value={typed.date}
            disabled={locked || saving}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        {/* Side by side on a phone too, here and in the forms below. */}
        <div className="grid grid-cols-2 gap-4 sm:contents">
          <div className="space-y-1.5">
            <Label htmlFor="cls-s">Start time</Label>
            <Input
              id="cls-s"
              type="time"
              value={typed.startTime}
              disabled={locked || saving}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cls-e">End time</Label>
            <Input
              id="cls-e"
              type="time"
              value={typed.endTime}
              disabled={locked || saving}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </div>
        </div>
        <fieldset disabled={locked || saving} className="min-w-0 disabled:opacity-50 sm:col-span-2">
          <CapacityFields value={typed.capacity} onChange={setCapacity} waitlistsOn={waitlistsOn} />
        </fieldset>
        <div className="min-w-0 sm:col-span-2">
          <PackageRuleField
            role="admin"
            value={typed.packageRule}
            onChange={setPackageRule}
            named={data.package_rule.packages}
            hint={EDIT_RULE_HINT}
            disabled={locked || saving}
          />
        </div>
      </div>
      {/* Ending the class is not the form's main action: on a phone it is not pinned with Save. */}
      {!disabled && cancelButton && <div className="mt-4 flex justify-end md:hidden">{cancelButton}</div>}
      {err && (
        <p className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
          {err}
        </p>
      )}
      {!disabled && (
        <FormActions className="mt-4 flex-wrap">
          {cancelButton && <div className="max-md:hidden">{cancelButton}</div>}
          <Button
            size="sm"
            onClick={handleSave}
            disabled={saving || cannotSave}
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            Save changes
          </Button>
        </FormActions>
      )}
      {cancelCopy && (
        <Dialog
          open
          onOpenChange={(o) => !o && setConfirmCancel(null)}
          title={cancelCopy.title}
          description={cancelCopy.body}
        >
          <DialogFooter className="mt-0">
            <Button variant="ghost" onClick={() => setConfirmCancel(null)}>
              {cancelCopy.keep}
            </Button>
            <Button variant="danger" onClick={handleConfirmedSave}>
              {cancelCopy.confirm}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {unsaved.dialog}
    </section>
  );
}

/* ------------------------------- PT session ------------------------------- */

function PtDetail({ id }: { id: string }) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [data, setData] = useState<SchedulePtDetail | null>(null);
  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);
  const [rooms, setRooms] = useState<CatalogRoom[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [edited, setEdited] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      const [d, ins, rm] = await Promise.all([
        fetchPtDetail(api, id),
        fetchActiveInstructors(api),
        fetchActiveRooms(api),
      ]);
      setData(d);
      setInstructors(ins);
      setRooms(rm);
    } catch (err) {
      setError(detailError(err, "Private session not found."));
    } finally {
      setLoading(false);
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCancelPt() {
    if (!api || !data) return;
    if (!data.pt_request_id) {
      setActionError("The member who requested this session was deleted, so it cannot be cancelled here.");
      return;
    }
    setActionError(null);
    setCancelOpen(true);
  }

  async function cancelWithNote(note: string | null) {
    if (!api || !data?.pt_request_id) return;
    // Cancellation is against the PT request, not this session.
    await cancelSession(api, "admin", data.pt_request_id, note);
    await load();
  }

  // Only the first read shows the spinner: a re-read after an action on one tab
  // keeps the page, and an edit begun on the other.
  if (loading && !data) return <LoadingDetail back={BACK} label="private session" />;
  if (error || !data)
    return <ErrorDetail back={BACK} kind="Private session" message={error ?? "Private session not found."} />;

  const state = computeEventState({
    startsAt: data.starts_at,
    endsAt: data.ends_at,
    lifecycle: data.lifecycle,
  });
  const typeLabel = data.session_type === "2on1" ? "2-on-1" : "1-on-1";

  return (
    <DetailFrame back={BACK}>
      <SessionHeader
        title={`Private session · ${typeLabel}`}
        badges={isManual(data) && <Badge tone="neutral">Manual</Badge>}
        state={state}
        session={data}
        places={{ text: `${data.clients.length} of ${seatLimit(data.session_type)} places taken` }}
        action={
          data.lifecycle === "active" &&
          data.clients.length > 0 && (
            <DeskLink
              role="admin"
              session={`pt:${data.id}`}
              startsAt={data.starts_at}
              locationId={data.location?.id ?? null}
            />
          )
        }
      />

      <CancelPtDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Cancel session"
        consequence={ptCancelConfirm(data)}
        onConfirm={cancelWithNote}
        errorMessage={(err) => sessionActionErrorMessage(err, "Couldn't cancel the session", timezone)}
      />

      <SessionTabs
        label="This session"
        tabs={[
          {
            value: "roster",
            label: "Roster",
            panel: <PtSessionMembers role="admin" data={data} onChanged={load} />,
          },
          {
            value: "details",
            label: edited ? "Session details, not saved" : "Session details",
            panel: (
              <>
                {actionError && (
                  <p role="alert" className="mb-4 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
                    {actionError}
                  </p>
                )}
                <DetailSection
                  action={
                    canCancelSession(data) && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleCancelPt}
                        className="text-error hover:text-error"
                      >
                        <Ban className="h-4 w-4" />
                        Cancel session
                      </Button>
                    )
                  }
                >
                  <DetailField label="Status">
                    <StateBadge state={state} />
                  </DetailField>
                  <DetailField label="Date" value={formatDate(timezone, data.starts_at)} />
                  <DetailField
                    label="Time"
                    value={`${formatTime(timezone, data.starts_at)} – ${formatTime(timezone, data.ends_at)}`}
                  />
                  <DetailField label="Format" value={typeLabel} />
                  <DetailField label="Instructor" value={data.instructor?.name ?? "—"} />
                  <DetailField label="Location" value={data.location?.name ?? "—"} />
                  <DetailField label="Room" value={data.room?.name ?? "—"} />
                </DetailSection>
                <PtEditor data={data} instructors={instructors} rooms={rooms} onSaved={load} onEdited={setEdited} />
              </>
            ),
          },
        ]}
      />
    </DetailFrame>
  );
}

function PtEditor({
  data: read,
  instructors,
  rooms,
  onSaved,
  onEdited,
}: {
  data: SchedulePtDetail;
  instructors: CatalogInstructor[];
  rooms: CatalogRoom[];
  onSaved: () => void | Promise<void>;
  /** Whether the form holds something not saved. */
  onEdited: (edited: boolean) => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  // The session the form was last filled from: what is not saved is told apart
  // from it, not from the newest read (as in `ClassEditor`).
  const [data, setFilledFrom] = useState(read);
  const disabled = read.lifecycle === "cancelled";
  const manual = isManual(data);

  const [sessionType, setSessionType] = useState<"1on1" | "2on1">(data.session_type);
  const [mainInstructorId, setMainInstructorId] = useState(data.main_instructor_id);
  const [mainPay, setMainPay] = useState(
    data.instructor_pay_sgd == null ? "" : String(data.instructor_pay_sgd),
  );
  const [supporting, setSupporting] = useState<SupportingRow[]>(
    data.supporting_instructors.map((s) => ({
      instructorId: s.id,
      pay: s.pay_sgd == null ? "" : String(s.pay_sgd),
    })),
  );
  const [locationId, setLocationId] = useState(data.location?.id ?? "");
  const [roomId, setRoomId] = useState(data.room?.id ?? "");
  const [date, setDate] = useState(localDay(timezone, data.starts_at));
  const [startTime, setStartTime] = useState(toHHMM(timezone, data.starts_at));
  const [endTime, setEndTime] = useState(toHHMM(timezone, data.ends_at));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Who taught a session that has started is a fact, whatever their leave says.
  const onLeave = useInstructorsOnLeave(canCancelSession(data) ? date : "");

  const storedPlace = { locationId: data.location?.id ?? "", roomId: data.room?.id ?? "" };
  const stored = {
    sessionType: data.session_type,
    mainInstructorId: data.main_instructor_id,
    mainPay: data.instructor_pay_sgd == null ? "" : String(data.instructor_pay_sgd),
    supporting: data.supporting_instructors.map((s) => ({
      instructorId: s.id,
      pay: s.pay_sgd == null ? "" : String(s.pay_sgd),
    })),
    ...storedPlace,
    date: localDay(timezone, data.starts_at),
    startTime: toHHMM(timezone, data.starts_at),
    endTime: toHHMM(timezone, data.ends_at),
  };
  const entered: typeof stored = {
    sessionType,
    mainInstructorId,
    mainPay,
    supporting,
    locationId,
    roomId: roomEntered(roomId, storedPlace, rooms),
    date,
    startTime,
    endTime,
  };
  const dirty = !disabled && !sameValue(entered, stored);
  const unsaved = useUnsavedChanges(dirty);
  useEffect(() => onEdited(dirty), [dirty, onEdited]);

  // Re-fill when the session is read again, unless staff are part way through
  // an edit, which stays as typed. A save of their own is always read back.
  const justSaved = useRef(false);
  useEffect(() => {
    if (read === data || (dirty && !justSaved.current)) return;
    justSaved.current = false;
    setFilledFrom(read);
    setSessionType(read.session_type);
    setMainInstructorId(read.main_instructor_id);
    setMainPay(read.instructor_pay_sgd == null ? "" : String(read.instructor_pay_sgd));
    setSupporting(
      read.supporting_instructors.map((s) => ({
        instructorId: s.id,
        pay: s.pay_sgd == null ? "" : String(s.pay_sgd),
      })),
    );
    setLocationId(read.location?.id ?? "");
    setRoomId(read.room?.id ?? "");
    setDate(localDay(timezone, read.starts_at));
    setStartTime(toHHMM(timezone, read.starts_at));
    setEndTime(toHHMM(timezone, read.ends_at));
  }, [read, data, dirty, timezone]);

  async function handleSave() {
    if (!api) return;
    if (!mainInstructorId || !locationId || !roomId) return;
    if (!date || !startTime || !endTime) return;
    if (!sessionTimes(timezone, { date, startTime, endTime }, data)) {
      setErr(END_BEFORE_START);
      return;
    }
    const badPay = payProblem([mainPay, ...supporting.map((s) => s.pay)]);
    if (badPay) {
      setErr(badPay);
      return;
    }
    setSaving(true);
    setErr(null);
    const roster = rosterEdit(entered, stored);
    try {
      await patchPtSession(api, timezone, data.id, {
        // KNOWN GAP: upgrading 1on1 -> 2on1 needs a partner, and this screen has
        // no way to name one. The backend accepts an optional `co_client_id` and
        // otherwise falls back to the request's existing co-client — so an
        // upgrade on a session whose request names nobody fails with
        // `partner_required` and the admin has no field to fix it with.
        // Needs a client picker here, shown only when switching to 2on1.
        // A manual session's type changes on the Members panel instead, which
        // asks for the partner and their package.
        ...(manual ? {} : { session_type: sessionType }),
        // Pay above all: it may have been set in Finance while this form was open.
        instructor_id: roster.main,
        instructor_pay_sgd: roster.mainPay,
        supporting_instructors: roster.supporting,
        location_id: locationId,
        room_id: roomId,
        ...changedTimes(timezone, data, { date, startTime, endTime }),
      });
      justSaved.current = true;
      await onSaved();
    } catch (e) {
      setErr(scheduleErrorMessage(e, "Save failed", timezone));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="mt-6 rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5">
      {unsaved.dialog}
      <h2 className="mb-4 text-base font-semibold text-ink">Edit private session</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        {!manual && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="pt-type">Format</Label>
              <SelectMenu
                id="pt-type"
                value={sessionType}
                disabled={disabled || saving}
                onChange={(v) => setSessionType(v as "1on1" | "2on1")}
                options={[
                  // A started 2-on-1 can't be changed to 1-on-1: the backend refuses it as it does a cancel.
                  {
                    value: "1on1",
                    label: "1-on-1",
                    disabled: data.session_type === "2on1" && !canCancelSession(data),
                  },
                  { value: "2on1", label: "2-on-1" },
                ]}
              />
            </div>
            <div className="hidden sm:block" />
          </>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="pt-main-ins">Main instructor</Label>
          <SelectMenu
            id="pt-main-ins"
            value={mainInstructorId}
            disabled={disabled || saving}
            onChange={setMainInstructorId}
            options={instructors.map((i) => instructorOption(i, onLeave, startTime))}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="pt-main-pay">Main instructor pay (S$)</Label>
          <PayInput
            id="pt-main-pay"
            placeholder="Optional"
            value={mainPay}
            disabled={disabled || saving}
            onChange={setMainPay}
            aria-describedby={mainInstructorId !== stored.mainInstructorId ? "pt-main-pay-check" : undefined}
          />
          {/* The box still holds what the last instructor was to be paid. */}
          {mainInstructorId !== stored.mainInstructorId && (
            <p id="pt-main-pay-check" role="status" className="text-xs text-warning-ink">
              Pay goes to whoever you pick: check this amount before you save.
            </p>
          )}
        </div>
        <SupportingInstructorsField
          instructors={instructors}
          mainInstructorId={mainInstructorId}
          value={supporting}
          onChange={setSupporting}
          onLeave={onLeave}
          startTime={startTime}
          disabled={disabled}
          saving={saving}
        />
        <LocationRoomFields
          idPrefix="pt"
          rooms={rooms}
          locationId={locationId}
          roomId={roomId}
          onLocationChange={setLocationId}
          onRoomChange={setRoomId}
          disabled={disabled || saving}
        />
        <div className="space-y-1.5">
          <Label htmlFor="pt-d">Date</Label>
          <Input
            id="pt-d"
            type="date"
            max={LATEST_DATE}
            value={date}
            disabled={disabled || saving}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <div className="grid grid-cols-2 gap-4 sm:contents">
          <div className="space-y-1.5">
            <Label htmlFor="pt-s">Start time</Label>
            <Input
              id="pt-s"
              type="time"
              value={startTime}
              disabled={disabled || saving}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pt-e">End time</Label>
            <Input
              id="pt-e"
              type="time"
              value={endTime}
              disabled={disabled || saving}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </div>
        </div>
      </div>
      {err && (
        <p className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
          {err}
        </p>
      )}
      {!disabled && (
        <FormActions className="mt-4">
          <Button
            size="sm"
            onClick={handleSave}
            disabled={saving || !mainInstructorId || !locationId || !roomId}
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            Save changes
          </Button>
        </FormActions>
      )}
    </section>
  );
}


/* ------------------------------- Corporate ------------------------------- */

function CorporateDetail({ id }: { id: string }) {
  const { api, accessibleLocations } = useWorkspace();
  const timezone = useStudioZone();
  const [data, setData] = useState<ScheduleCorporateSession | null>(null);
  const [pkg, setPkg] = useState<ScheduleCorporatePackageBrief | null>(null);
  const [pkgFailed, setPkgFailed] = useState(false);
  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);
  const [rooms, setRooms] = useState<CatalogRoom[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      const [d, ins, rm] = await Promise.all([
        fetchCorporateSession(api, id),
        fetchActiveInstructors(api),
        fetchActiveRooms(api),
      ]);
      setData(d);
      setInstructors(ins);
      setRooms(rm);
      try {
        setPkg(await fetchCorporatePackageBrief(api, d.corporate_package_id));
        setPkgFailed(false);
      } catch (err) {
        // The page stands without its package, but says it couldn't load it:
        // a title and a link that vanish without a word read as having none.
        setPkg(null);
        setPkgFailed(!answeredElsewhere(err));
      }
    } catch (err) {
      setError(detailError(err, "Corporate session not found."));
    } finally {
      setLoading(false);
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function retryPackage() {
    if (!api || !data) return;
    try {
      setPkg(await fetchCorporatePackageBrief(api, data.corporate_package_id));
      setPkgFailed(false);
    } catch {
      setPkgFailed(true);
    }
  }

  if (loading) return <LoadingDetail back={BACK} label="corporate session" />;
  if (error || !data)
    return (
      <ErrorDetail back={BACK} kind="Corporate session" message={error ?? "Corporate session not found."} />
    );

  const state = computeEventState({
    startsAt: data.starts_at,
    endsAt: data.ends_at,
    lifecycle: data.lifecycle,
  });
  const mainName =
    instructors.find((i) => i.id === data.main_instructor_id)?.name ?? "Unknown";
  const locationName =
    (data.location_id
      ? accessibleLocations.find((l) => l.id === data.location_id)?.name
      : data.location_text) ?? "—";
  const roomName = data.room_id ? rooms.find((r) => r.id === data.room_id)?.name ?? "—" : "—";
  const meta = [
    formatDate(timezone, data.starts_at),
    `${formatTime(timezone, data.starts_at)} – ${formatTime(timezone, data.ends_at)}`,
    mainName,
    locationName,
    roomName,
  ].filter((x): x is string => Boolean(x));

  return (
    <DetailFrame back={BACK}>
      <DetailHeader
        badge={<Badge tone="neutral">Corporate</Badge>}
        state={state}
        title={pkg?.name ?? "Corporate session"}
        meta={meta}
        action={
          pkg && (
            <Link
              href={`/admin/packages/corporate/${pkg.id}/edit`}
              className="inline-flex h-9 items-center rounded-md border border-border bg-card px-3 text-xs text-muted hover:border-accent/40 hover:text-ink pointer-coarse:min-h-tap sm:h-8"
            >
              View package
            </Link>
          )
        }
      />
      {pkgFailed && (
        <LoadFailure
          what="the corporate package"
          variant="inline"
          detail="Its name and link are missing until it loads."
          onRetry={retryPackage}
          className="mb-3"
        />
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Customer" value={data.client_name} />
        <Stat
          label="Supporting instructors"
          value={
            data.supporting_instructor_ids.length === 0
              ? "—"
              : String(data.supporting_instructor_ids.length)
          }
          sub={
            data.supporting_instructor_ids.length > 0
              ? data.supporting_instructor_ids
                  .map((sid) => instructors.find((i) => i.id === sid)?.name ?? "Unknown")
                  .join(", ")
              : undefined
          }
        />
        <Stat label="Room" value={roomName} sub={locationName} />
      </div>
      <CorporateEditor
        session={data}
        instructors={instructors}
        rooms={rooms}
        onSaved={load}
      />
    </DetailFrame>
  );
}

function CorporateEditor({
  session,
  instructors,
  rooms,
  onSaved,
}: {
  session: ScheduleCorporateSession;
  instructors: CatalogInstructor[];
  rooms: CatalogRoom[];
  onSaved: () => void | Promise<void>;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const cancelled = session.lifecycle === "cancelled";

  const initialDate = localDay(timezone, session.starts_at);
  const initialStart = toHHMM(timezone, session.starts_at);
  const initialEnd = toHHMM(timezone, session.ends_at);

  const [clientName, setClientName] = useState(session.client_name);
  const [mainInstructorId, setMainInstructorId] = useState(session.main_instructor_id);
  const [supportingInstructorIds, setSupportingInstructorIds] = useState<string[]>(
    session.supporting_instructor_ids,
  );
  const [locationId, setLocationId] = useState(session.location_id ?? "");
  const [roomId, setRoomId] = useState(session.room_id ?? "");
  const [date, setDate] = useState(initialDate);
  const [startTime, setStartTime] = useState(initialStart);
  const [endTime, setEndTime] = useState(initialEnd);
  const [saving, setSaving] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const onLeave = useInstructorsOnLeave(date);

  const storedPlace = { locationId: session.location_id ?? "", roomId: session.room_id ?? "" };
  const stored = {
    clientName: session.client_name,
    mainInstructorId: session.main_instructor_id,
    // The form drops a main instructor listed as supporting too.
    supportingInstructorIds: session.supporting_instructor_ids.filter((sid) => sid !== session.main_instructor_id),
    ...storedPlace,
    date: initialDate,
    startTime: initialStart,
    endTime: initialEnd,
  };
  const entered: typeof stored = {
    clientName,
    mainInstructorId,
    supportingInstructorIds: supportingInstructorIds.filter((sid) => sid !== mainInstructorId),
    locationId,
    roomId: roomEntered(roomId, storedPlace, rooms),
    date,
    startTime,
    endTime,
  };
  const unsaved = useUnsavedChanges(!cancelled && !sameValue(entered, stored));

  useEffect(() => {
    setClientName(session.client_name);
    setMainInstructorId(session.main_instructor_id);
    setSupportingInstructorIds(session.supporting_instructor_ids);
    setLocationId(session.location_id ?? "");
    setRoomId(session.room_id ?? "");
    setDate(localDay(timezone, session.starts_at));
    setStartTime(toHHMM(timezone, session.starts_at));
    setEndTime(toHHMM(timezone, session.ends_at));
  }, [session, timezone]);

  useEffect(() => {
    if (!mainInstructorId) return;
    setSupportingInstructorIds((prev) => prev.filter((sid) => sid !== mainInstructorId));
  }, [mainInstructorId]);

  const availableForSupporting = useMemo(
    () =>
      instructors.filter(
        (i) => i.id !== mainInstructorId && !supportingInstructorIds.includes(i.id),
      ),
    [instructors, mainInstructorId, supportingInstructorIds],
  );

  async function handleSave() {
    if (!api) return;
    if (!clientName.trim() || !mainInstructorId || !locationId || !roomId) return;
    if (!date || !startTime || !endTime) return;
    if (!sessionTimes(timezone, { date, startTime, endTime }, session)) {
      setErr(END_BEFORE_START);
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      await patchCorporateSession(api, session.id, {
        client_name: clientName.trim(),
        main_instructor_id: mainInstructorId,
        supporting_instructor_ids: supportingInstructorIds,
        location_id: locationId,
        room_id: roomId,
        ...changedTimes(timezone, session, { date, startTime, endTime }),
      });
      await onSaved();
    } catch (e) {
      setErr(scheduleErrorMessage(e, "Failed", timezone));
    } finally {
      setSaving(false);
    }
  }

  async function handleCancel() {
    if (!api) return;
    if (!confirm("Cancel this corporate session?")) return;
    setCancelBusy(true);
    setErr(null);
    try {
      await cancelCorporateSession(api, session.id);
      await onSaved();
    } catch (e) {
      setErr(scheduleErrorMessage(e, "Failed", timezone));
    } finally {
      setCancelBusy(false);
    }
  }

  return (
    <section className="mt-6 rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5">
      {unsaved.dialog}
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">Session</h2>
        {!cancelled && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleCancel}
            disabled={cancelBusy || saving}
            className="text-error hover:text-error"
          >
            {cancelBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Ban className="h-4 w-4" />
            )}
            Cancel session
          </Button>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="cor-client">Customer name</Label>
          <Input
            id="cor-client"
            value={clientName}
            disabled={cancelled || saving}
            onChange={(e) => setClientName(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cor-main">Main instructor</Label>
          <SelectMenu
            id="cor-main"
            value={mainInstructorId}
            disabled={cancelled || saving}
            onChange={setMainInstructorId}
            options={instructors.map((i) => instructorOption(i, onLeave, startTime))}
          />
        </div>
        <div className="space-y-1.5">
          <Label>Supporting instructors</Label>
          {/* Far enough apart on a touch screen that one × never answers for the next. */}
          <div className="flex flex-wrap items-center gap-2 pointer-coarse:gap-4">
            {supportingInstructorIds.map((sid) => {
              const name = instructors.find((i) => i.id === sid)?.name ?? "Unknown";
              return (
                <span
                  key={sid}
                  className="inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs text-ink"
                >
                  {name}
                  <button
                    type="button"
                    data-compact
                    disabled={cancelled || saving}
                    onClick={() =>
                      setSupportingInstructorIds((prev) =>
                        prev.filter((x) => x !== sid),
                      )
                    }
                    className="tap-area -my-1 -mr-1.5 inline-flex h-6 w-6 items-center justify-center rounded-full text-muted hover:text-ink disabled:opacity-50"
                    aria-label={`Remove ${name}`}
                  >
                    ×
                  </button>
                </span>
              );
            })}
            {!cancelled && availableForSupporting.length > 0 && (
              <SelectMenu
                ariaLabel="Add supporting instructor"
                value=""
                disabled={saving}
                onChange={(v) => setSupportingInstructorIds((prev) => [...prev, v])}
                className="w-auto"
                size="sm"
                placeholder={
                  supportingInstructorIds.length === 0 ? "+ Add supporting instructor" : "+ Add another"
                }
                options={availableForSupporting.map((i) => instructorOption(i, onLeave, startTime))}
              />
            )}
            {supportingInstructorIds.length === 0 && availableForSupporting.length === 0 && (
              <span className="text-xs text-muted">No additional instructors available.</span>
            )}
          </div>
        </div>
        <LocationRoomFields
          idPrefix="cor"
          rooms={rooms}
          locationId={locationId}
          roomId={roomId}
          onLocationChange={setLocationId}
          onRoomChange={setRoomId}
          disabled={cancelled || saving}
        />
        <div className="space-y-1.5">
          <Label htmlFor="cor-d">Date</Label>
          <Input
            id="cor-d"
            type="date"
            max={LATEST_DATE}
            value={date}
            disabled={cancelled || saving}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <div className="grid grid-cols-2 gap-4 sm:contents">
          <div className="space-y-1.5">
            <Label htmlFor="cor-s">Start time</Label>
            <Input
              id="cor-s"
              type="time"
              value={startTime}
              disabled={cancelled || saving}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cor-e">End time</Label>
            <Input
              id="cor-e"
              type="time"
              value={endTime}
              disabled={cancelled || saving}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </div>
        </div>
      </div>
      {err && (
        <p className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
          {err}
        </p>
      )}
      {!cancelled && (
        <FormActions className="mt-4">
          <Button
            size="sm"
            onClick={handleSave}
            disabled={
              saving || !clientName.trim() || !mainInstructorId || !locationId || !roomId
            }
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            Save changes
          </Button>
        </FormActions>
      )}
    </section>
  );
}

/** The studio's wall-clock `HH:MM` of an instant: what the form's time field holds. */
function toHHMM(timezone: string, iso: string): string {
  return localClock(timezone, iso);
}

/* ------------------------------- Shared ------------------------------- */

function detailError(err: unknown, notFoundMsg: string): string {
  if (err instanceof ApiError) return err.status === 404 ? notFoundMsg : `HTTP ${err.status}`;
  return "Network error";
}

