// The portal's catalog surface: instructors, rooms, locations and class types.
// Shapes mirror be/src/routes/portal/admin/{instructors,rooms,locations,class-types}.ts.
//
// Every read here returns *active* rows only (`fetchPayableInstructors`, which
// says so, aside), and that is the whole point of the module: the backend already drops archived rooms, locations and class types,
// but `GET /portal/admin/instructors` returns archived instructors unless a
// status filter is passed. A caller that re-types `!i.archived_at` is one
// forgotten filter from listing an archived instructor. So the rows returned here deliberately carry no `archived_at` —
// there is nothing left for a caller to filter on.
//
// Takes the backend handle as a parameter rather than reaching for React
// context, following `ManualPayrollDialog` — which also makes these callable
// without a session.

import type { Api } from "@/lib/api";

// Catalog lookups are opened by six screens/dialogs and change rarely, so raw
// responses are cached at module level: concurrent mounts share one request
// and navigating between screens doesn't refetch. A failed fetch is evicted so
// the next caller retries.
// ponytail: 60s TTL is the staleness ceiling — a newly created instructor/room
// can take up to a minute to appear in other open pickers. Wire explicit
// invalidation into the create flows if that ever bites.
const CATALOG_TTL_MS = 60_000;
const catalogCache = new Map<string, { at: number; promise: Promise<unknown> }>();

function cachedGet<T>(api: Api, path: string): Promise<T> {
  const hit = catalogCache.get(path);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.promise as Promise<T>;
  const promise = api.get<T>(path).catch((err) => {
    catalogCache.delete(path);
    throw err;
  });
  catalogCache.set(path, { at: Date.now(), promise });
  return promise;
}

/** Whether this read would be answered from here, without a request (`page-reads.ts`). */
export function catalogHolds(path: string): boolean {
  const hit = catalogCache.get(path);
  return hit !== undefined && Date.now() - hit.at < CATALOG_TTL_MS;
}

/** On sign-in and sign-out (`portal-auth.ts`), after a change of someone's permissions, and in tests. */
export function clearCatalogCache(): void {
  catalogCache.clear();
}

export interface CatalogInstructor {
  id: string;
  name: string;
}

export interface CatalogRoom {
  id: string;
  location_id: string;
  name: string;
}

export interface CatalogLocation {
  id: string;
  name: string;
}

export interface CatalogClassType {
  id: string;
  name: string;
}

/**
 * Instructors that are not archived — including pending invitees, who are
 * schedulable. Filtered here rather than via `?status=active`, which would drop
 * the pending ones.
 */
export async function fetchActiveInstructors(api: Api): Promise<CatalogInstructor[]> {
  const res = await cachedGet<{
    instructors: Array<CatalogInstructor & { archived_at: string | null }>;
  }>(api, "/portal/admin/instructors");
  return res.instructors.filter((i) => !i.archived_at);
}

/**
 * Every instructor, those archived marked as such: for paying someone, who may
 * be owed for work done before they left. Scheduling asks `fetchActiveInstructors`.
 */
export async function fetchPayableInstructors(api: Api): Promise<(CatalogInstructor & { archived: boolean })[]> {
  const res = await cachedGet<{
    instructors: Array<CatalogInstructor & { archived_at: string | null }>;
  }>(api, "/portal/admin/instructors");
  return res.instructors.map((i) => ({ id: i.id, name: i.name, archived: i.archived_at !== null }));
}

/**
 * Instructors a PT session may be given to, or a PT package bound to: active,
 * with Manage PT sessions on. Narrower than `fetchActiveInstructors`, which
 * classes, workshops and corporate sessions list; the backend refuses anyone
 * else. One built before it said so (`for_pt`) judges only that they have joined.
 */
export async function fetchPtInstructors(api: Api): Promise<CatalogInstructor[]> {
  const res = await cachedGet<{
    instructors: Array<CatalogInstructor & { status: string; for_pt?: boolean }>;
  }>(api, "/portal/admin/instructors");
  return res.instructors.filter((i) => i.for_pt ?? i.status === "active");
}

/** Rooms across all locations; archived ones are excluded by the backend. */
export async function fetchActiveRooms(api: Api): Promise<CatalogRoom[]> {
  const res = await cachedGet<{ rooms: CatalogRoom[] }>(api, "/portal/admin/rooms");
  return res.rooms;
}

/** The same rooms, read through the instructor's own catalog. */
/** An instructor as the Instructor portal's catalog names them: no contact details or pay. */
export interface InstructorName {
  id: string;
  name: string;
  status: "pending" | "active" | "archived";
  archived_at: string | null;
}

/**
 * Every instructor of the studio, archived included, for the Full studio
 * schedule's names and Instructor filter.
 */
export async function fetchInstructorNames(api: Api): Promise<InstructorName[]> {
  const res = await cachedGet<{ instructors: InstructorName[] }>(api, "/portal/instructor/catalog/instructors");
  return res.instructors;
}

export async function fetchInstructorRooms(api: Api): Promise<CatalogRoom[]> {
  const res = await cachedGet<{ rooms: CatalogRoom[] }>(api, "/portal/instructor/catalog/rooms");
  return res.rooms;
}

/** Locations; archived ones are excluded by the backend. */
export async function fetchActiveLocations(api: Api): Promise<CatalogLocation[]> {
  const res = await cachedGet<{ locations: CatalogLocation[] }>(api, "/portal/admin/locations");
  return res.locations;
}

/** Class types; archived ones are excluded by the backend. */
export async function fetchActiveClassTypes(api: Api): Promise<CatalogClassType[]> {
  const res = await cachedGet<{ class_types: CatalogClassType[] }>(api, "/portal/admin/class-types");
  return res.class_types;
}
