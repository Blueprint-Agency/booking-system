"use client";
import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button, Dialog, DialogFooter, Input, Label, Notice, RowAction, Segments, SelectMenu } from "@/components/ui";
import { LocationRoomFields } from "@/components/schedule/location-room-fields";
import {
  instructorOption,
  useInstructorsOnLeave,
} from "@/components/schedule/instructor-leave";
import { EARLIEST_DATE, LATEST_DATE, currentHourTime } from "@/lib/formatters";
import { confirmPast } from "@/lib/past-time";
import { END_BEFORE_START, sessionTimes } from "@/lib/session-times";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { scheduleErrorMessage, type Slot } from "@/lib/schedule";
import {
  fetchActiveInstructors,
  fetchActiveRooms,
  type CatalogInstructor,
  type CatalogRoom,
} from "@/lib/catalog";
import type { CorporateRequest } from "@/types";

/**
 * Schedules a pending corporate request. Mirrors the PT
 * schedule-from-request-dialog, but drives instructor/location/room options
 * from the live admin catalog endpoints and POSTs to the corporate-requests
 * schedule endpoint. No class-type / slot pre-fill — corporate requests carry
 * no proposed slots.
 */
export function ScheduleFromCorporateRequestDialog({
  request,
  slot,
  onClose,
  onScheduled,
}: {
  request: CorporateRequest;
  /** Slot picked off the timetable grid, seeding date and time. */
  slot?: Slot;
  onClose: () => void;
  onScheduled: () => void;
}) {
  const { api, activeLocationId } = useWorkspace();
  const timezone = useStudioZone();

  const [instructors, setInstructors] = useState<CatalogInstructor[]>([]);
  const [rooms, setRooms] = useState<CatalogRoom[]>([]);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [date, setDate] = useState(slot?.date ?? "");
  const [startTime, setStartTime] = useState(slot?.start ?? currentHourTime(timezone));
  const [endTime, setEndTime] = useState(slot?.end ?? currentHourTime(timezone, 1));
  const [mainInstructorId, setMainInstructorId] = useState("");
  const [supportingInstructorIds, setSupportingInstructorIds] = useState<
    string[]
  >([]);
  const [locationId, setLocationId] = useState(activeLocationId ?? "");
  const [roomId, setRoomId] = useState("");
  // Default to the client's suggested off-site venue when they gave one; else a studio.
  const [locationMode, setLocationMode] = useState<"studio" | "custom">(
    request.preferredLocation ? "custom" : "studio",
  );
  const [customLocation, setCustomLocation] = useState(
    request.preferredLocation ?? "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const onLeave = useInstructorsOnLeave(date);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    void (async () => {
      try {
        const [ins, rm] = await Promise.all([
          fetchActiveInstructors(api),
          fetchActiveRooms(api),
        ]);
        if (cancelled) return;
        setInstructors(ins);
        setRooms(rm);
      } catch {
        if (cancelled) return;
        setCatalogError("Couldn’t load the instructors and rooms.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    if (activeLocationId && !locationId) setLocationId(activeLocationId);
  }, [activeLocationId, locationId]);

  const availableForSupporting = useMemo(
    () =>
      instructors.filter(
        (i) =>
          i.id !== mainInstructorId &&
          !supportingInstructorIds.includes(i.id),
      ),
    [instructors, mainInstructorId, supportingInstructorIds],
  );

  // Drop the main instructor from supporting if it gets selected as main.
  useEffect(() => {
    if (!mainInstructorId) return;
    setSupportingInstructorIds((prev) =>
      prev.filter((id) => id !== mainInstructorId),
    );
  }, [mainInstructorId]);

  const isCustomLocation = locationMode === "custom";
  const trimmedCustomLocation = customLocation.trim();
  const locationReady = isCustomLocation
    ? trimmedCustomLocation.length > 0
    : Boolean(locationId);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!api || submitting) return;
    if (!mainInstructorId || !locationReady) return;
    if (!date || !startTime || !endTime) return;

    // Wall times at the studio, whatever zone this browser is in.
    const times = sessionTimes(timezone, { date, startTime, endTime });
    if (!times) {
      setSubmitError(END_BEFORE_START);
      return;
    }

    // The backend takes a past corporate session as it stands, so the yes only
    // sends it.
    // Busy while the question is up, so a second press sends nothing.
    setSubmitting(true);
    if (!(await confirmPast("session", timezone, times))) {
      setSubmitting(false);
      return;
    }
    setSubmitError(null);
    try {
      await api.post(
        `/portal/admin/corporate-requests/${request.id}/schedule`,
        {
          main_instructor_id: mainInstructorId,
          supporting_instructor_ids: supportingInstructorIds,
          // Studio location (with optional room) OR a free-text off-site venue.
          ...(isCustomLocation
            ? { location_text: trimmedCustomLocation }
            : {
                location_id: locationId,
                ...(roomId ? { room_id: roomId } : {}),
              }),
          starts_at: times.startsAt.toISOString(),
          ends_at: times.endsAt.toISOString(),
        },
      );
      onScheduled();
    } catch (err) {
      setSubmitError(scheduleErrorMessage(err, "Failed", timezone));
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Schedule corporate session"
      // Studio or Custom venue is a pair of buttons, which the dialog can't see change.
      dirty={locationMode !== (request.preferredLocation ? "custom" : "studio") ? true : undefined}
      busy={submitting}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        <p className="break-words text-sm text-muted">
          <span className="font-medium text-ink">{request.client.name}</span>, {request.package.name}
        </p>

        {catalogError && <Notice tone="red">{catalogError}</Notice>}

        {/* One column on a phone: two leave the instructor select too narrow
            to read a name. */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Date</Label>
            <Input
              type="date"
              min={EARLIEST_DATE}
              max={LATEST_DATE}
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="corporate-main-instructor">Main instructor</Label>
            <SelectMenu
              id="corporate-main-instructor"
              value={mainInstructorId}
              onChange={setMainInstructorId}
              options={instructors.map((i) => instructorOption(i, onLeave, startTime))}
            />
          </div>
          <div className="grid grid-cols-2 gap-3 sm:contents">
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
          </div>
        </div>

        {/* Location: a studio (with optional room) or the client's own off-site venue. */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label>Location</Label>
            <Segments
              label="Location"
              value={locationMode}
              onChange={setLocationMode}
              options={[
                { value: "studio", label: "Studio" },
                { value: "custom", label: "Custom venue" },
              ]}
            />
          </div>

          {isCustomLocation ? (
            <div className="space-y-1.5">
              <Input
                value={customLocation}
                onChange={(e) => setCustomLocation(e.target.value)}
                placeholder="Customer office / venue address"
              />
              {request.preferredLocation && (
                <p className="text-xs text-muted">
                  Customer suggested:{" "}
                  <span className="text-ink">{request.preferredLocation}</span>
                </p>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <LocationRoomFields
                idPrefix="corp-req"
                rooms={rooms}
                locationId={locationId}
                roomId={roomId}
                onLocationChange={setLocationId}
                onRoomChange={setRoomId}
                locationLabel="Studio"
                roomOptional
              />
            </div>
          )}
        </div>

        <div className="space-y-1.5">
          <Label>Supporting instructors</Label>
          {supportingInstructorIds.length > 0 && (
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {supportingInstructorIds.map((sid) => {
                const name = instructors.find((i) => i.id === sid)?.name ?? "Unknown";
                return (
                  <li key={sid} className="flex items-center justify-between gap-3 py-0.5 pl-3">
                    <span className="min-w-0 break-words text-ink">{name}</span>
                    <RowAction
                      danger
                      onClick={() => setSupportingInstructorIds((prev) => prev.filter((x) => x !== sid))}
                      aria-label={`Remove ${name}`}
                    >
                      Remove
                    </RowAction>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {availableForSupporting.length > 0 && (
              <SelectMenu
                ariaLabel="Add supporting instructor"
                value=""
                onChange={(v) => setSupportingInstructorIds((prev) => [...prev, v])}
                className="w-auto"
                placeholder="Add supporting instructor"
                options={availableForSupporting.map((i) => instructorOption(i, onLeave, startTime))}
              />
            )}
            {supportingInstructorIds.length === 0 &&
              availableForSupporting.length === 0 && (
                <span className="text-xs text-muted">
                  No additional instructors available.
                </span>
              )}
          </div>
        </div>

        {submitError && <Notice tone="red">{submitError}</Notice>}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={
              submitting ||
              !mainInstructorId ||
              !locationReady ||
              !date ||
              !startTime ||
              !endTime
            }
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            Schedule session
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
