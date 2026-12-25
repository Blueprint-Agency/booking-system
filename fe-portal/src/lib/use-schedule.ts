"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { answeredElsewhere } from "@/lib/failed-read";
import { useWorkspace } from "@/lib/workspace-context";
import {
  scheduleEntryFromApi,
  type ApiScheduleEntry,
  type ScheduleEntry,
  type ScheduleKind,
} from "@/lib/schedule-entry";

export type { ApiScheduleEntry, ScheduleEntry, ScheduleKind };

export interface ScheduleFilters {
  from?: string;
  to?: string;
  type?: ScheduleKind;
  instructorId?: string;
  classTypeId?: string;
  locationId?: string;
  /**
   * An Entity id (not a slug: the member app's routes take one). Narrows
   * classes on every surface, My schedule included; workshops, private and
   * corporate sessions stay in view.
   */
  entityId?: string;
}

/**
 * Whose timetable: the Admin's is the studio's, narrowed by the filters; the
 * Instructor's is the caller's own, and the backend ignores the narrowing; the
 * Instructor's Full studio schedule is the studio's, as the Admin's.
 */
const TIMETABLE_PATH = {
  admin: "/portal/admin/schedule",
  instructor: "/portal/instructor/schedule",
  instructorStudio: "/portal/instructor/schedule/studio",
} as const;

export function useSchedule(
  filters: ScheduleFilters,
  opts: {
    surface?: keyof typeof TIMETABLE_PATH;
    /** False holds the read back, e.g. until the timetable knows which week it is on. */
    enabled?: boolean;
  } = {},
) {
  const { api } = useWorkspace();
  const [entries, setEntries] = useState<ScheduleEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { from, to, type, instructorId, classTypeId, locationId, entityId } = filters;
  const path = TIMETABLE_PATH[opts.surface ?? "admin"];
  const enabled = opts.enabled ?? true;
  // What `entries` were read for (whose timetable, which days and filters), or
  // null after a failed read.
  const wanted = [path, from, to, type, instructorId, classTypeId, locationId, entityId].join("|");
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  // Only the latest read may land: stepping quickly (a month at a time on the
  // List) must never draw the range just left over the one now shown.
  const latest = useRef(0);
  // Whose timetable `entries` holds: another's is never drawn under this one's title.
  const shownPath = useRef(path);

  const load = useCallback(async () => {
    if (!api || !enabled) return;
    const seq = ++latest.current;
    if (shownPath.current !== path) {
      shownPath.current = path;
      setEntries([]);
    }
    setLoading(true);
    setError(null);
    try {
      const query: Record<string, string | undefined> = {
        from,
        to,
        type,
        instructor_id: instructorId,
        class_type_id: classTypeId,
        location_id: locationId,
        entity: entityId,
      };
      const res = await api.get<{ entries: ApiScheduleEntry[] }>(path, query);
      if (seq !== latest.current) return;
      setEntries(res.entries.map(scheduleEntryFromApi));
      setLoadedFor(wanted);
    } catch (err) {
      if (seq !== latest.current) return;
      // A `401` ends the session (`lib/session-expiry.ts`) and the shell sends
      // the person to sign in; maintenance puts up the maintenance screen. Both
      // replace this page, so no failure is drawn for them.
      if (!answeredElsewhere(err)) {
        setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
      }
      setEntries([]);
      setLoadedFor(null);
    } finally {
      if (seq === latest.current) setLoading(false);
    }
  }, [api, enabled, path, wanted, from, to, type, instructorId, classTypeId, locationId, entityId]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Whether `entries` are what is asked for now. False from the moment the
   * range or a filter moves until its own sessions arrive; a reload of the same
   * ones leaves it true.
   */
  const loaded = loadedFor === wanted;

  return { entries, loading, loaded, error, reload: load };
}
