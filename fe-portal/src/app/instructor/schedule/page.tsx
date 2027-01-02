"use client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Button, ContentLoading, LoadFailure, PageHeader } from "@/components/ui";
import { answeredElsewhere } from "@/lib/failed-read";
import { fetchInstructorNames, type InstructorName } from "@/lib/catalog";
import {
  SCOPE_OPTIONS,
  matchesStudioFilters,
  parseScope,
  type ScheduleScope,
} from "@/lib/instructor-schedule-scope";
import { CancelClassDialog } from "@/components/schedule/cancel-class-dialog";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";
import { gridDays, gridWindow } from "@/lib/schedule-grid";
import { useStudioZone } from "@/components/brand/brand-provider";
import { PtRequestPickerDialog } from "@/components/schedule/pt-request-picker-dialog";
import {
  GRID_BOX,
  GRID_SCROLLS,
  Legend,
  SCHEDULE_CARD,
  ScheduleCalendar,
  WeekStrip,
  type CalendarResolver,
} from "@/components/schedule/schedule-calendar";
import { ScheduleListView } from "@/components/schedule/schedule-list-view";
import {
  AddKindButtons,
  PICKING,
  PickSlotBanner,
  ScheduleFilters,
  ScheduleToolbar,
  TYPE_FILTER_OPTIONS,
  gridHeading,
  shortGridHeading,
  stepCursor,
  type AddKind,
  type ScheduleFilter,
} from "@/components/schedule/schedule-toolbar";
import { slotHref, type Slot } from "@/lib/schedule";
import { useSchedule, type ScheduleEntry } from "@/lib/use-schedule";
import { useEntities } from "@/lib/use-entities";
import { ALL_ENTITIES, showEntityFilter } from "@/lib/entities";
import { entityFilterOptions, entityFilterQuery } from "@/lib/schedule-entity-filter";
import { useSchedulePosition } from "@/lib/use-schedule-position";
import { myCalendarHref, myScheduleRow } from "@/lib/my-schedule";
import { activeFilterCount } from "@/lib/schedule-filters";

type Kind = "class" | "pt";
type FilterType = "all" | ScheduleEntry["kind"];

/** Where the tab keeps whether the page is on My schedule or the Full studio schedule. */
const SCOPE_KEY = "instructor-schedule-scope";

const noSubscription = () => () => {};

function readStoredScope(): string {
  try {
    return window.sessionStorage.getItem(SCOPE_KEY) ?? "";
  } catch {
    // Storage blocked: open on My schedule.
    return "";
  }
}

const ADD_KINDS: AddKind<Kind>[] = [
  { kind: "class", label: "Class", noun: "class" },
  { kind: "pt", label: "PT Session", short: "PT", noun: "PT session" },
];

/**
 * An Instructor's timetable: their own (the classes they teach, the private
 * sessions they run, and the workshops and corporate sessions they are on), or,
 * switched to the Full studio schedule, the studio's whole one — every
 * instructor's, with booked counts — to pick a slot knowing what else is on.
 * The Admin's Schedule, drawn the same way — Add class and Add PT session arm
 * the grid and the slot picked seeds the form, and the List lays the month out
 * by week — with only what their Instructor Permissions allow. Only their own
 * class or private session opens a page.
 */
export default function InstructorSchedulePage() {
  const router = useRouter();
  const { api, may, accessibleLocations, currentStaff } = useWorkspace();
  const timezone = useStudioZone();
  // New class, Repeat weekly and Cancel are Schedule classes; the timetable is not.
  const canSchedule = may("schedule_classes");
  // A PT session put on their calendar (from a request or by hand) is Manage PT sessions'.
  const canTakePt = may("take_pt_bookings");
  const addKinds = ADD_KINDS.filter((k) => (k.kind === "class" ? canSchedule : canTakePt));

  // Kept across a trip to a class's page and back, as the Admin's Schedule is.
  const { cursor, view, today, ready, setDate, setView, open } =
    useSchedulePosition("instructor-schedule-position");
  const openDay = useCallback((day: string) => open(day, "day"), [open]);
  const list = view === "list";
  const scrolls = view === "day" || view === "week";
  // My schedule or the Full studio schedule, kept for the tab like the position.
  // The stored choice is only known in the browser: null while the server draws
  // the page and through hydration, then what the tab kept ("" for nothing).
  const storedScope = useSyncExternalStore(noSubscription, readStoredScope, () => null);
  const scopeReady = storedScope !== null;
  const [chosenScope, setChosenScope] = useState<ScheduleScope | null>(null);
  const scope = chosenScope ?? parseScope(storedScope);
  const chooseScope = (next: ScheduleScope) => {
    setChosenScope(next);
    try {
      window.sessionStorage.setItem(SCOPE_KEY, next);
    } catch {
      // Not kept for the tab.
    }
  };
  const studio = scope === "studio";
  const [type, setType] = useState<FilterType>("all");
  const [instructorId, setInstructorId] = useState("all");
  const [locationId, setLocationId] = useState("all");
  // An Entity id, or ALL_ENTITIES; on both My schedule and the Full studio schedule.
  const [entityPick, setEntityPick] = useState(ALL_ENTITIES);
  const [addMode, setAddMode] = useState<Kind | null>(null);
  const [pickedSlot, setPickedSlot] = useState<Slot | null>(null);
  // The box the day and week grids scroll in.
  const scrollBox = useRef<HTMLDivElement>(null);
  // Cancel-own-class from the List: only ever offered for a class this instructor leads.
  const [cancelling, setCancelling] = useState<ScheduleEntry | null>(null);

  const range = useMemo(
    () => ({ ...gridDays(view, cursor), ...gridWindow(timezone, view, cursor) }),
    [view, cursor, timezone],
  );
  const { entities: entityChoices } = useEntities("instructor");
  const entityId = entityFilterQuery(entityPick, entityChoices);
  const { entries, loading, loaded, error, reload } = useSchedule(
    // The Entity narrows classes on the server, in both scopes; workshops stay in view.
    { from: range.from, to: range.to, entityId },
    { surface: studio ? "instructorStudio" : "instructor", enabled: ready && scopeReady },
  );

  // The names the Full studio schedule puts on other instructors' entries.
  const [instructors, setInstructors] = useState<InstructorName[]>([]);
  const [instructorsFailed, setInstructorsFailed] = useState(false);
  const [instructorsAttempt, setInstructorsAttempt] = useState(0);
  useEffect(() => {
    if (!api || !studio) return;
    let cancelled = false;
    void (async () => {
      try {
        // Cached for a minute, so switching back and forth asks once.
        const rows = await fetchInstructorNames(api);
        if (cancelled) return;
        setInstructors(rows);
        setInstructorsFailed(false);
      } catch (err) {
        if (!cancelled && !answeredElsewhere(err)) setInstructorsFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, studio, instructorsAttempt]);
  const instructorById = useMemo(() => new Map(instructors.map((i) => [i.id, i.name])), [instructors]);
  const filterInstructors = useMemo(
    // A pending invitee can be scheduled, so can be filtered to.
    () => instructors.filter((i) => !i.archived_at),
    [instructors],
  );

  const visibleEntries = useMemo(
    () =>
      entries.filter((e) => {
        if (type !== "all" && e.kind !== type) return false;
        if (studio && !matchesStudioFilters(e, { instructorId, locationId })) return false;
        const start = Date.parse(e.startsAt);
        return start >= Date.parse(range.from) && start < Date.parse(range.to);
      }),
    [entries, range, type, studio, instructorId, locationId],
  );

  const locationById = useMemo(
    () => new Map(accessibleLocations.map((l) => [l.id, l.name])),
    [accessibleLocations],
  );
  const staffId = currentStaff?.id ?? null;
  const resolver = useMemo<CalendarResolver>(
    () => ({
      // On their own calendar a block names no instructor and keeps the row for
      // the kind of session and the place; the studio's names whose it is.
      instructorName: studio
        ? (id) =>
            instructorById.get(id) ?? (instructorsFailed ? "–" : instructors.length > 0 ? "Unknown" : "")
        : () => "",
      locationName: (id) => (id ? (locationById.get(id) ?? "Studio") : ""),
      // Only their own class or private session opens; another's shows but opens nothing.
      href: (e) => myCalendarHref(e, staffId),
    }),
    [studio, instructorById, instructors.length, instructorsFailed, locationById, staffId],
  );
  const activeFilters = activeFilterCount({ type, instructorId, locationId, entityId }, studio);
  const clearFilters = () => {
    setType("all");
    setInstructorId("all");
    setLocationId("all");
    setEntityPick(ALL_ENTITIES);
  };
  const filters: ScheduleFilter[] = [
    // Not counted as narrowing anything: it is which timetable, and the title says it.
    { label: "Whose schedule", value: scope, options: SCOPE_OPTIONS, onChange: (v) => chooseScope(parseScope(v)) },
    { label: "Type", value: type, options: TYPE_FILTER_OPTIONS, onChange: (v) => setType(v as FilterType) },
    ...(studio
      ? [
          {
            label: "Instructor",
            value: instructorId,
            options: [{ val: "all", label: "All instructors" }, ...filterInstructors.map((i) => ({ val: i.id, label: i.name }))],
            onChange: setInstructorId,
          },
        ]
      : []),
    // Still shown while a location is picked, so a filter in force can be undone.
    ...(studio && (accessibleLocations.length > 1 || locationId !== "all")
      ? [
          {
            label: "Location",
            value: locationId,
            options: [{ val: "all", label: "All locations" }, ...accessibleLocations.map((l) => ({ val: l.id, label: l.name }))],
            onChange: setLocationId,
          },
        ]
      : []),
    ...(showEntityFilter(entityChoices)
      ? [{ label: "Entity", value: entityId ?? ALL_ENTITIES, options: entityFilterOptions(entityChoices), onChange: setEntityPick }]
      : []),
  ];
  const viewer = { staffId, canScheduleClasses: canSchedule };

  const clearAdd = () => {
    setAddMode(null);
    setPickedSlot(null);
  };

  // A slot is picked on a grid, so arming a "+" from the List opens the week.
  const arm = (kind: Kind | null) => {
    setAddMode(kind);
    if (kind && list) setView("week");
  };

  // A class is created on its own page; a PT session from a pending request or
  // by hand, in a picker over the grid.
  const pickSlot = (slot: Slot) => {
    if (addMode === "class") {
      clearAdd();
      router.push(slotHref("/instructor/schedule/new/class", slot));
      return;
    }
    setPickedSlot(slot);
  };

  return (
    <div data-fills-screen={scrolls || undefined} className={!scrolls && addMode ? PICKING : undefined}>
      <PageHeader
        title={studio ? "Studio schedule" : "My schedule"}
        actions={addKinds.length > 0 && <AddKindButtons kinds={addKinds} armed={addMode} onArm={arm} />}
      />
      <ScheduleFilters filters={filters} active={activeFilters} onClear={clearFilters} />

      <div className={SCHEDULE_CARD}>
        <ScheduleToolbar
          view={view}
          heading={gridHeading(view, cursor, range.first, range.last)}
          shortHeading={shortGridHeading(view, cursor, range.first, range.last, today)}
          onStep={(dir) => setDate(stepCursor(view, cursor, today, dir))}
          onView={(v) => {
            setView(v);
            if (v === "list") setAddMode(null);
          }}
          filters={filters}
          active={activeFilters}
          onClear={clearFilters}
        />

        {studio && instructorsFailed && !error && (
          <LoadFailure
            what="the instructor names"
            detail="Entries show no instructor until they load."
            onRetry={() => setInstructorsAttempt((n) => n + 1)}
          />
        )}

        <PickSlotBanner what={ADD_KINDS.find((k) => k.kind === addMode)?.noun} onCancel={() => setAddMode(null)} />

        {view === "day" && <WeekStrip day={cursor} onPick={setDate} />}
        {/* `isolate` keeps the grid's own layers under the tab bar. */}
        <div ref={scrollBox} className={cn(GRID_BOX, scrolls && GRID_SCROLLS, scrolls && addMode && PICKING)}>
          {/* A schedule that failed to load is never drawn as an empty week. */}
          {error ? (
            <LoadFailure what={studio ? "the studio schedule" : "your schedule"} onRetry={reload} className="py-16" />
          ) : loading && !loaded && entries.length === 0 ? (
            <ContentLoading label="Loading the schedule" />
          ) : view === "list" ? (
            <ScheduleListView
              key={range.first}
              cursor={cursor}
              entries={visibleEntries}
              resolver={resolver}
              empty={
                activeFilters > 0
                  ? "Nothing matching the filters this week."
                  : studio
                    ? "Nothing on at the studio this week."
                    : "Nothing on your schedule this week."
              }
              rowAction={(e) =>
                myScheduleRow(e, viewer).canCancel ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-error hover:bg-error/5"
                    onClick={() => setCancelling(e)}
                  >
                    Cancel
                  </Button>
                ) : null
              }
            />
          ) : (
            <ScheduleCalendar
              view={view}
              cursor={cursor}
              weekStart={range.first}
              entries={visibleEntries}
              loaded={loaded}
              scrollBox={scrollBox}
              resolver={resolver}
              onPickSlot={addMode ? pickSlot : null}
              onOpenDay={openDay}
            />
          )}
          {scrolls && <Legend className="mt-0 p-gutter md:hidden" />}
        </div>
      </div>

      <Legend className={scrolls ? "max-md:hidden" : undefined} />

      {addMode === "pt" && pickedSlot && (
        <PtRequestPickerDialog
          role="instructor"
          slot={pickedSlot}
          onClose={clearAdd}
          onScheduled={() => {
            toast.success("Session scheduled");
            clearAdd();
            void reload();
          }}
        />
      )}

      <CancelClassDialog
        role="instructor"
        target={
          cancelling && cancelling.kind === "class"
            ? {
                id: cancelling.id,
                label: cancelling.label,
                startsAt: cancelling.startsAt,
                bookedCount: cancelling.bookedCount,
              }
            : null
        }
        onClose={() => setCancelling(null)}
        onCancelled={async () => {
          setCancelling(null);
          await reload();
        }}
      />
    </div>
  );
}
