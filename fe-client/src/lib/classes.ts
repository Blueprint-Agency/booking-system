"use client";

import { useEffect, useRef } from "react";
import { holdsClassPackage } from "./can-book";
import { useMemberSession } from "./member-auth";
import { useClientPackages } from "./use-client-packages";
import { useCachedResource } from "./resource-cache";
import { ApiError, publicApi, useApi, type Api } from "./api";
import type { ApiClassWaitlist } from "./waitlist";
import type { ApiClash } from "./clash";
import type { PickerPayload, UnlimitedPlanCoverage } from "./package-picker";
import type { ApiPackageRule } from "./package-rule";
import type { PublicEntity } from "./entities";

export interface ApiClassLocation {
  id: string;
  name: string;
  address: string | null;
  /** The Location's Google Maps link, set on the portal's Locations page. */
  gmaps_url: string | null;
}

/** An instructor as a class names them: `photo_url` is their Profile picture, or null, when only their name is shown. */
export interface ApiInstructorRef {
  id: string;
  name: string;
  photo_url: string | null;
}

export interface ApiClassCard {
  id: string;
  class_type: { id: string; name: string };
  /** The Entity the class is under, through its Class Type. Optional: a backend from before Entities omits it. */
  entity?: PublicEntity | null;
  /** Main instructor — kept for back-compat alongside `main_instructor_id`. */
  instructor: ApiInstructorRef;
  main_instructor_id: string;
  supporting_instructor_ids: string[];
  /** Back-compat — [main, ...supporting]. */
  instructor_ids: string[];
  location: ApiClassLocation | null;
  room: { id: string; name: string } | null;
  starts_at: string;
  ends_at: string;
  credit_cost: number;
  /** An online seat is free. Whether, never how many: seat counts are the studio's. */
  has_seats: boolean;
  lifecycle: string;
  is_booked?: boolean;
  /**
   * Signed in only: the member's own booking this class overlaps, which they
   * must cancel before they can book it (one body, one class at a time).
   */
  clash?: ApiClash | null;
  /** The class's line (spec-waitlist.md §9). `my_entry` is null when signed out. */
  waitlist: ApiClassWaitlist;
  /**
   * The class takes only some packages (its Package rule is not `all`). Just
   * the flag, for the row's "Some packages" hint; which ones is in the detail.
   */
  restricted: boolean;
}

/**
 * `GET /public/classes/:id` — the card, plus what only the class detail
 * overlay shows: the class type's description, the Location's address and map
 * link, the supporting instructors, and the Package rule with its packages named.
 */
export interface ApiClassDetail extends Omit<ApiClassCard, "class_type" | "location"> {
  class_type: { id: string; name: string; difficulty: string; description: string | null };
  location: ApiClassLocation | null;
  supporting_instructors: ApiInstructorRef[];
  package_rule: ApiPackageRule;
}

export interface ApiLocationFull {
  id: string;
  name: string;
  address: string | null;
  gmaps_url: string | null;
  phone: string | null;
}

export interface ClassFilters {
  location_id?: string;
  instructor_id?: string;
  class_type_id?: string;
  /** An Entity's slug. Part of the cache key with the rest, so one Entity's list is never drawn under another. */
  entity?: string;
  from?: string;
  to?: string;
}

function fetchClasses(api: Api, signedIn: boolean, filters: ClassFilters): Promise<ApiClassCard[]> {
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) if (v) query[k] = v;
  return (
    signedIn
      ? api.get<{ classes: ApiClassCard[] }>("/me/classes", query)
      : publicApi.get<{ classes: ApiClassCard[] }>("/public/classes", query)
  ).then((res) => res.classes);
}

/** `enabled: false` holds the read (still loading) until the filters are known. */
export function useClasses(
  filters: ClassFilters,
  { enabled = true }: { enabled?: boolean } = {},
): {
  data: ApiClassCard[] | null;
  loading: boolean;
  error: ApiError | Error | null;
  /** Re-read the feed in place — no loading state, so rows update rather than blink. */
  refresh: () => Promise<void>;
} {
  const { isLoaded, session } = useMemberSession();
  const api = useApi();

  const filtersKey = JSON.stringify(filters);
  // Fetch the public feed immediately instead of waiting for the session read —
  // anonymous visitors get classes ~a second sooner. When it resolves a
  // session the key moves to the member's and /me/classes is read for
  // booked-state; for anonymous visitors it stays put, so no double fetch.
  const who = isLoaded && session ? session.userId : null;
  const { data, loading, error, refresh } = useCachedResource(
    enabled ? `classes:${who ?? "public"}:${filtersKey}` : null,
    () => fetchClasses(api, who !== null, filters),
  );

  // The public feed stays up while the member's own read of the same window
  // is on its way: only the booked marks change, so the rows update in place
  // rather than blank into the spinner and back. A new filter does wait.
  const shownFilters = useRef<string | null>(null);
  if (!loading) shownFilters.current = filtersKey;
  const swappingIdentity = loading && data !== null && shownFilters.current === filtersKey;

  return { data, loading: loading && !swappingIdentity, error, refresh };
}

/**
 * Locations, class types and instructors barely change within a member's
 * visit: read once, shared by every mount, and drawn at once on the next
 * page that wants them (`resource-cache.ts`), re-read quietly behind it.
 */
function useCachedList<T>(
  key: string,
  fetcher: () => Promise<T[]>,
  options?: { optional?: boolean },
): { data: T[] | null; loading: boolean } {
  const { data, loading } = useCachedResource(key, fetcher, options);
  return { data, loading };
}

const getLocations = async () => {
  const res = await publicApi.get<{ locations: ApiLocationFull[] }>("/public/locations");
  return res.locations;
};

const getClassTypes = async () => {
  const res = await publicApi.get<{ class_types: ApiClassType[] }>("/public/class-types");
  return res.class_types;
};

/** An instructor the studio offers for private sessions, as the public roster states them. */
export interface ApiInstructorLite {
  id: string;
  name: string;
  bio: string | null;
  photo_url: string | null;
}

const getInstructors = async () => {
  const res = await publicApi.get<{ instructors: ApiInstructorLite[] }>("/public/instructors");
  return res.instructors;
};

/**
 * The instructors the studio offers for private sessions — the checkout picker
 * for an Instructor-Bound PT package. Deliberately the same listing the
 * backend's binding rule checks a pick against, so the picker can never offer
 * somebody the purchase would then be refused for. `data` is null while it has
 * not been read, a failed read included; empty is a studio offering nobody.
 */
export function useInstructors(): {
  data: ApiInstructorLite[] | null;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const { data, loading, refresh } = useCachedResource("public:instructors", getInstructors);
  return { data, loading, refresh };
}

export function useLocations(options?: { optional?: boolean }): {
  data: ApiLocationFull[] | null;
  loading: boolean;
} {
  return useCachedList("public:locations", getLocations, options);
}

export interface ApiClassType {
  id: string;
  name: string;
  /** The Entity it belongs to; null or absent on one with none (or an older backend). */
  entity_id?: string | null;
}

/** Active class types for the PT request form's dropdown. Public (no auth). */
export function useClassTypes(): { data: ApiClassType[] | null; loading: boolean } {
  return useCachedList("public:class-types", getClassTypes);
}

export interface ClassEntitlements {
  trial_used: boolean;
  has_active_unlimited: boolean;
  has_active_bundle_credits: boolean;
  /**
   * The Home Location of the member's first live Unlimited Plan (a running one
   * before a Dormant one), or null when they hold none. A member may hold plans
   * at several Locations; `unlimited_plans` lists them all.
   */
  unlimited_location: { id: string; name: string } | null;
  /**
   * Every live Unlimited Plan, running ones first: its Home Location and
   * whether an Add-On makes it Cover every Location. The schedule compares
   * these against the Location already on every class card, so the class list
   * stays anonymous and cacheable (`planCoverage` in package-picker.ts).
   * Presentation only — booking is the enforcement.
   */
  unlimited_plans: UnlimitedPlanCoverage[];
  /**
   * The plan `unlimited_location` names, and whether it already Covers both
   * Locations. Decided by the backend.
   */
  unlimited_plan_id: string | null;
  unlimited_covers_both: boolean;
  /** The Cross-Location Add-On's rate, as the nudge on an uncovered class quotes it (§5). */
  cross_location_rate_sgd: string;
  /** Some class package is running right now. Several may be. Backend-derived. */
  class_family_running: boolean;
}

/**
 * `GET /me/classes/:id`: the class detail plus the member's own class
 * packages, each Eligible to pay or with the reason it is not, and the Default
 * payer.
 */
export type ApiMemberClassDetail = ApiClassDetail & PickerPayload;

export function fetchMemberClass(api: Api, classId: string): Promise<ApiMemberClassDetail> {
  return api.get<ApiMemberClassDetail>(`/me/classes/${classId}`);
}

/** `GET /public/classes/:id`: the class detail for a visitor who is not signed in. */
export function fetchPublicClass(classId: string): Promise<ApiClassDetail> {
  return publicApi.get<ApiClassDetail>(`/public/classes/${classId}`);
}

/** Whether the signed-in client currently holds something that can pay for a class. */
export function useCanBookClass(): {
  canBook: boolean;
  loaded: boolean;
  entitlements: ClassEntitlements | null;
} {
  const { isLoaded, session } = useMemberSession();
  const api = useApi();
  const { packages, isUnlimited, classCredits, loading: packagesLoading } = useClientPackages();
  const { data: ent, loading, refresh } = useCachedResource(
    isLoaded && session ? `me:${session.userId}:class-entitlements` : null,
    () => api.get<{ entitlements: ClassEntitlements }>("/me/class-packages").then((res) => res.entitlements),
  );

  // The member's packages were read again (a cancel, a purchase): what they
  // hold may have changed, so this answer is read again too. Not for their first
  // landing, which is no change: this answer was asked for alongside it.
  const readFor = useRef<typeof packages | null>(null);
  useEffect(() => {
    if (packagesLoading || readFor.current === packages) return;
    const first = readFor.current === null;
    readFor.current = packages;
    if (!first) void refresh();
  }, [packages, packagesLoading, refresh]);

  if (!isLoaded) return { canBook: false, loaded: false, entitlements: null };
  if (!session) return { canBook: false, loaded: true, entitlements: null };
  const canBook = holdsClassPackage(ent, { isUnlimited, classCredits });
  return { canBook, loaded: !loading, entitlements: ent };
}

