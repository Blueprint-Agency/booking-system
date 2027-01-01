/** A timetable's filters as picked. "all", or no Entity, is not narrowing anything. */
export interface ScheduleFilterPicks {
  type: string;
  instructorId: string;
  /** An Instructor's Full studio schedule only: an Admin's location is the switcher's. */
  locationId?: string;
  entityId: string | undefined;
}

/**
 * How many filters are narrowing a timetable: what the Filters button says.
 * `studioWide` is whether the timetable is the whole studio's, where an
 * instructor and a location can be picked; on an Instructor's own schedule a
 * pick left over from the other one narrows nothing.
 */
export function activeFilterCount(picks: ScheduleFilterPicks, studioWide = true): number {
  return [
    picks.type !== "all",
    studioWide && picks.instructorId !== "all",
    studioWide && (picks.locationId ?? "all") !== "all",
    picks.entityId !== undefined,
  ].filter(Boolean).length;
}
