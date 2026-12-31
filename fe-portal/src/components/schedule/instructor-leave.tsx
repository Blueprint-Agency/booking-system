"use client";
import { useEffect, useMemo, useState } from "react";
import { useWorkspace } from "@/lib/workspace-context";
import { answeredElsewhere } from "@/lib/failed-read";
import { awayOverDays, halfOfDay, instructorOptionLabel, type HalfDay, type LeaveEntry } from "@/lib/leave";
import type { CatalogInstructor } from "@/lib/catalog";

/**
 * "Who is away on this date" for the instructor pickers on the scheduling
 * screens — class create/edit, PT scheduling/edit, corporate scheduling/edit,
 * and the workshop editor, which asks about several dates at once.
 *
 * This is a HINT, never the enforcement. The backend refuses an assignment that
 * lands on pending or approved leave (services/schedule/occupancy), and it does
 * so whatever this screen last managed to fetch, so the save is safe. But a
 * failed load is not "nobody is away": every option is then marked "leave not
 * checked" (`unchecked`), so the admin is not told a free day by silence. An
 * option is disabled only to save the admin a pointless round trip — nothing
 * here decides anything.
 *
 * Reads the all-staff `GET /portal/leave-calendar` with from == to == the chosen
 * date. Nothing leave-specific is added to the backend for the picker.
 */

/**
 * Who is away on the queried date, and whether that is known. `away` maps an
 * instructor id to the shape of their absence; absent = free, when `unchecked`
 * is false.
 */
export interface InstructorLeave {
  away: ReadonlyMap<string, HalfDay>;
  unchecked: boolean;
}

interface LeaveRead {
  entries: readonly LeaveEntry[];
  unchecked: boolean;
}

const NO_LEAVE: LeaveRead = { entries: [], unchecked: false };
const LEAVE_UNCHECKED: LeaveRead = { entries: [], unchecked: true };

/** Every absence between two dates, inclusive; none while either is "". */
function useLeaveBetween(from: string, to: string): LeaveRead {
  const { api } = useWorkspace();
  const [read, setRead] = useState<LeaveRead>(NO_LEAVE);

  useEffect(() => {
    if (!api || !from || !to) {
      setRead(NO_LEAVE);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.get<{ leave: LeaveEntry[] }>("/portal/leave-calendar", { from, to });
        if (!cancelled) setRead({ entries: res.leave ?? [], unchecked: false });
      } catch (err) {
        // A `401` ends the session and maintenance replaces the page; neither is this read's to flag.
        if (!cancelled) setRead(answeredElsewhere(err) ? NO_LEAVE : LEAVE_UNCHECKED);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, from, to]);

  return read;
}

/** `date` is `YYYY-MM-DD`, or "" before the admin has picked one — nobody is
 *  greyed until there is a date to be away on. */
export function useInstructorsOnLeave(date: string): InstructorLeave {
  const read = useLeaveBetween(date, date);
  return useMemo(() => {
    const away = new Map<string, HalfDay>();
    for (const e of read.entries) {
      const prev = away.get(e.staff.id);
      // Two requests on one date (a pending one on top of an approved one, or
      // both halves) — the stricter reading wins.
      away.set(e.staff.id, prev === undefined || prev === e.half_day ? e.half_day : "none");
    }
    return { away, unchecked: read.unchecked };
  }, [read]);
}

/**
 * The same hint for a workshop, whose instructors teach all its days: who is
 * away for any of `days`. Its options take no `startTime`; each day's is already
 * read here.
 */
export function useInstructorsOnLeaveOver(
  days: readonly { date: string; startTime?: string }[],
): InstructorLeave {
  const dates = days.map((d) => d.date).filter(Boolean).sort();
  const read = useLeaveBetween(dates[0] ?? "", dates[dates.length - 1] ?? "");
  return useMemo(
    () => ({ away: awayOverDays(read.entries, days), unchecked: read.unchecked }),
    [read, days],
  );
}

/**
 * One instructor in a `<select>`, labelled and greyed when they are away.
 *
 * A whole-day absence is always `disabled`. A half day is disabled only when the
 * screen knows the intended `startTime` AND that start falls in the half they
 * are away for — a morning absence still leaves the afternoon teachable. With no
 * start time the half is labelled and left pickable, and a class straddling the
 * boundary counts as the half it starts in: this is a hint, so it may be laxer
 * than the save, never stricter.
 */
export function InstructorOption({
  instructor,
  onLeave,
  startTime,
}: {
  instructor: CatalogInstructor;
  onLeave: InstructorLeave;
  /** The class's intended start, `HH:MM`. Omitted where the form has no time. */
  startTime?: string;
}) {
  const half = onLeave.away.get(instructor.id);
  return (
    <option
      value={instructor.id}
      disabled={half === "none" || (half !== undefined && half === halfOfDay(startTime))}
      className={half ? "text-muted" : undefined}
    >
      {instructorOptionLabel(instructor.name, half, onLeave.unchecked)}
    </option>
  );
}
