"use client";
import { Plus, Trash2 } from "lucide-react";
import { Button, Input, Label } from "@/components/ui";
import { CapacityFields } from "@/components/schedule/capacity-fields";
import { useStudioZone } from "@/components/brand/brand-provider";
import { todayIso } from "@/lib/formatters";
import { addDays } from "@/lib/studio-time";
import { dayStarted } from "@/lib/workshop-form";
import type { Capacity, WorkshopDay } from "@/types";

type Mode = "range" | "individual";

export interface RoomOption {
  id: string;
  name: string;
}

function defaultCapacity(): Capacity {
  return { waitlist: 0, onlineBooking: 12, buffer: 0 };
}

export function newDay(date: string): WorkshopDay {
  return {
    id: `wd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    date,
    startTime: "09:00",
    endTime: "12:00",
    roomId: "",
    capacity: defaultCapacity(),
  };
}

/** Every calendar day from `start` to `end`, inclusive. Plain days: no zone is involved. */
function expandRange(start: string, end: string): string[] {
  if (!start || !end || start > end) return [];
  const out: string[] = [];
  let cur = start;
  while (cur <= end) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

export function WorkshopDaysEditor({
  mode,
  onModeChange,
  rangeStart,
  rangeEnd,
  onRangeChange,
  days,
  onChange,
  rooms,
  locationChosen,
  roomsUnknown = false,
}: {
  mode: Mode;
  onModeChange: (m: Mode) => void;
  rangeStart: string;
  rangeEnd: string;
  onRangeChange: (start: string, end: string) => void;
  days: WorkshopDay[];
  onChange: (days: WorkshopDay[]) => void;
  rooms: RoomOption[];
  locationChosen: boolean;
  /** The rooms could not be read, so an empty list is not "no rooms". */
  roomsUnknown?: boolean;
}) {
  const timezone = useStudioZone();
  function regenerateFromRange(start: string, end: string) {
    onRangeChange(start, end);
    const dates = expandRange(start, end);
    onChange(
      dates.map((d, i) => {
        const existing = days[i];
        return existing ? { ...existing, date: d } : newDay(d);
      })
    );
  }

  function addIndividual() {
    const last = days[days.length - 1]?.date ?? todayIso(timezone);
    onChange([...days, newDay(addDays(last, 7))]);
  }

  function updateDay(id: string, patch: Partial<WorkshopDay>) {
    onChange(days.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }

  function removeDay(id: string) {
    onChange(days.filter((d) => d.id !== id));
  }

  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  // A range redraws its days from the start date, so one that has begun keeps it.
  const heldDates = sorted.filter((d) => dayStarted(d)).map((d) => d.date);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {(["range", "individual"] as Mode[]).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => onModeChange(m)}
            className={`rounded-full border px-3 py-1.5 text-xs ${
              mode === m
                ? "border-accent bg-accent/10 text-ink"
                : "border-border bg-card text-muted"
            }`}
          >
            {m === "range" ? "Date range" : "Individual dates"}
          </button>
        ))}
      </div>

      {mode === "range" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="ws-range-start" className="text-xs">
              Start date
            </Label>
            <Input
              id="ws-range-start"
              type="date"
              min={todayIso(timezone)}
              value={rangeStart}
              disabled={heldDates.length > 0}
              onChange={(e) => {
                const start = e.target.value;
                // Keep end on/after start.
                const end = rangeEnd && rangeEnd < start ? start : rangeEnd;
                regenerateFromRange(start, end);
              }}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="ws-range-end" className="text-xs">
              End date
            </Label>
            <Input
              id="ws-range-end"
              type="date"
              min={heldDates.at(-1) ?? (rangeStart || todayIso(timezone))}
              value={rangeEnd}
              onChange={(e) => regenerateFromRange(rangeStart, e.target.value)}
            />
          </div>
        </div>
      )}

      <div className="space-y-3">
        {sorted.map((d, idx) => (
          // A group per day, so "Room" is read as the room of that day.
          <div
            key={d.id}
            role="group"
            aria-label={`Day ${idx + 1}`}
            className="space-y-3 rounded-lg border border-border bg-paper p-3"
          >
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted">
                Day {idx + 1}
              </div>
              {mode === "individual" && (
                <button
                  type="button"
                  onClick={() => removeDay(d.id)}
                  className="-my-1 rounded p-2 text-muted hover:text-error"
                  aria-label="Remove day"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {dayStarted(d) && (
              <p className="text-xs text-muted">This day has started, so its date and time can no longer change.</p>
            )}
            {/* Below md the date takes its own row and the two times share the
                next: a native date picker squeezed into half a card clipped. */}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              <div className="col-span-2 min-w-0 space-y-1 md:col-span-1">
                <Label htmlFor={`${d.id}-date`} className="text-xs">
                  Date
                </Label>
                <Input
                  id={`${d.id}-date`}
                  type="date"
                  min={todayIso(timezone)}
                  value={d.date}
                  disabled={mode === "range" || dayStarted(d)}
                  onChange={(e) => updateDay(d.id, { date: e.target.value })}
                />
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor={`${d.id}-start`} className="text-xs">
                  Start time
                </Label>
                <Input
                  id={`${d.id}-start`}
                  type="time"
                  value={d.startTime}
                  disabled={dayStarted(d)}
                  onChange={(e) => updateDay(d.id, { startTime: e.target.value })}
                />
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor={`${d.id}-end`} className="text-xs">
                  End time
                </Label>
                <Input
                  id={`${d.id}-end`}
                  type="time"
                  min={d.startTime || undefined}
                  value={d.endTime}
                  disabled={dayStarted(d)}
                  aria-invalid={!!d.endTime && !!d.startTime && d.endTime <= d.startTime}
                  onChange={(e) => updateDay(d.id, { endTime: e.target.value })}
                />
                {d.endTime && d.startTime && d.endTime <= d.startTime && (
                  <p className="text-xs text-error">End must be after start.</p>
                )}
              </div>
              <div className="col-span-2 space-y-1 md:col-span-3">
                <Label htmlFor={`${d.id}-room`} className="text-xs">
                  Room{" "}
                  <span className="text-error" aria-hidden>
                    *
                  </span>
                </Label>
                <select
                  id={`${d.id}-room`}
                  value={d.roomId}
                  required
                  disabled={!locationChosen}
                  onChange={(e) => updateDay(d.id, { roomId: e.target.value })}
                  aria-invalid={locationChosen && !d.roomId}
                  className={`flex h-10 w-full rounded-lg border bg-card px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
                    locationChosen && !d.roomId ? "border-error" : "border-border"
                  }`}
                >
                  <option value="">
                    {locationChosen ? "Select room…" : "Pick a location first"}
                  </option>
                  {rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
                {locationChosen && rooms.length === 0 && !roomsUnknown && (
                  <p className="text-xs text-error">
                    No rooms at this location yet — add one under Building Blocks → Rooms.
                  </p>
                )}
              </div>
            </div>
            <CapacityFields
              value={d.capacity}
              onChange={(cap) => updateDay(d.id, { capacity: cap })}
            />
          </div>
        ))}
      </div>

      {mode === "individual" && (
        <Button type="button" size="sm" variant="ghost" onClick={addIndividual}>
          <Plus className="h-3.5 w-3.5" /> Add date
        </Button>
      )}
      {days.length === 0 && mode === "range" && (
        <p className="text-xs text-muted">Set a start and end date to generate day rows.</p>
      )}
    </div>
  );
}
