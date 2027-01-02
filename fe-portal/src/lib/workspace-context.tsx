"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { AccessDenied } from "@/components/auth/access-denied";
import { confirmOnThisPage } from "@/lib/confirm-store";
import { authFailure } from "@/lib/access-refusal";
import { ApiError, makeApi, type Api } from "@/lib/api";
import { answeredElsewhere } from "@/lib/failed-read";
import { reportError } from "@/lib/report-error";
import { knownPermissions, mayDo, type InstructorPermission } from "@/lib/instructor-permissions";
import { runsStudio } from "@/lib/staff-role";
import { sessionTenantRefusal } from "@/lib/session-tenant";
import { STORAGE_KEY_LOC, STORAGE_KEY_SEVERAL, dropEarlyReads } from "@/lib/early-reads";
import { getPortalToken, signOutPortal, usePortalSession } from "@/lib/portal-auth";
import {
  assertLoadedInFull,
  confirmArchive,
  latestRead,
  locationsToManage,
  workspaceLocations,
  type FullListStatus,
} from "@/lib/location-list";
import type { Location, StaffRole, StaffUser } from "@/types";

/**
 * Namespaced for the platform, not for tenant #1 — this was the first
 * studio's initials, on every studio's portal. Isolation was never at stake
 * (each studio is its own origin, so its `localStorage` is its own), but the
 * name was one studio's on all of them. Renaming drops whatever location a
 * browser had remembered, which the picker re-asks for on the next visit.
 */
export { STORAGE_KEY_LOC };

interface AuthMePayload {
  id: string;
  email: string;
  name: string;
  role: StaffRole;
  status: "pending" | "active" | "archived";
  photo_url: string | null;
  /** The Instructor Permissions held: every one for an Admin (be/docs/adr/0012). */
  permissions?: string[];
  locations: Array<{ id: string; name: string; address: string | null }>;
}

interface LocationApiRow {
  id: string;
  name: string;
  address: string | null;
  gmaps_url: string | null;
  phone: string | null;
  archived_at: string | null;
}

function locationFromApi(row: LocationApiRow): Location {
  return {
    id: row.id,
    name: row.name,
    address: row.address ?? "",
    gmapsUrl: row.gmaps_url ?? "",
    phone: row.phone ?? "",
    archivedAt: row.archived_at,
  };
}

interface WorkspaceContextValue {
  loading: boolean;
  /** Who is signed in could not be read (neither a sign-out nor a refusal): Try again is `refresh`. */
  meFailed: boolean;
  currentStaff: StaffUser | null;
  role: StaffRole | null;
  /** The Instructor Permissions `me` reported, known keys only. */
  permissions: InstructorPermission[];
  /** Whether the signed-in staff member may do what `key` grants (`mayDo`). */
  may: (key: InstructorPermission) => boolean;
  /**
   * What the workspace switcher and read-only screens list: the full list once
   * it has loaded, the staff payload's short list (active ones only; names, no
   * phone or Maps link) until then. Never edit a location from this; use
   * `manageableLocations`. A screen that names archived ones asks for the full
   * list with `useFullLocations`.
   */
  locations: Location[];
  /** Every location, archived included, from the full read: empty unless it has loaded. Only for a screen with `useFullLocations`. */
  manageableLocations: Location[];
  /** Whether the full list has loaded; edit, archive and restore wait for "loaded". */
  locationsStatus: FullListStatus;
  /** What `useFullLocations` calls. */
  openFullLocations: () => void;
  /** Reads the full list again after it failed. */
  retryLocations: () => Promise<void>;
  accessibleLocations: Location[];
  activeLocation: Location | null;
  activeLocationId: string | null;
  setActiveLocationId: (id: string) => void;
  // Location CRUD passthroughs — call backend then refresh.
  addLocation: (loc: Location) => Promise<void> | void;
  updateLocation: (loc: Location) => Promise<void> | void;
  // false when the admin backed out of the strand warning.
  archiveLocation: (id: string) => Promise<boolean>;
  restoreLocation: (id: string) => Promise<void> | void;
  // Kept for compat with DevRoleSwitcher (now a no-op — real auth is the staff session).
  switchStaff: (id: string) => void;
  updateStaffGrants: (ids: string[]) => void;
  allStaff: StaffUser[]; // unused in prod; kept for DevRoleSwitcher compat
  api: Api | null;
  refresh: () => Promise<void>;
  /** After the signed-in staff member uploads or removes their own picture. */
  setOwnPhoto: (photoUrl: string | null) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

/**
 * The signed-in staff member at this studio, and the gate in front of every
 * studio page.
 *
 * **This is the gate.** The Next proxy cannot see a bearer token, so it lets
 * every studio route through; here, no session means `/login?next=…`, and a
 * session is only used once it is known to belong to this studio.
 *
 * `hostTenantId` is the studio the hostname resolved to, read by the layout off
 * the header the proxy set — the one input this needs that a client component
 * cannot work out for itself.
 */
export function WorkspaceProvider({
  children,
  hostTenantId,
}: {
  children: ReactNode;
  hostTenantId: string | null;
}) {
  const { isLoaded, session } = usePortalSession();
  const isSignedIn = session !== null;
  const router = useRouter();
  const pathname = usePathname();

  const [loading, setLoading] = useState(true);
  // `/portal/auth/me` failed for a reason that is neither a sign-out nor a refusal.
  const [meFailed, setMeFailed] = useState(false);
  /**
   * The backend's refusal code, when it has told us this session may not be
   * here. Held rather than acted on: a 403 is an answer about *this account on
   * this hostname*, not a reason to destroy a session that is valid elsewhere.
   */
  const [denied, setDenied] = useState<{ reason: string | null } | null>(null);
  const [currentStaff, setCurrentStaff] = useState<StaffUser | null>(null);
  // Read on every `me`, so a switch an Admin flipped shows after the next load.
  const [permissions, setPermissions] = useState<InstructorPermission[]>([]);
  // The staff payload's locations: names and addresses only. Kept apart from
  // the full list, which a failed read must never be replaced by.
  const [shortLocations, setShortLocations] = useState<Location[]>([]);
  const [fullLocations, setFullLocations] = useState<Location[] | null>(null);
  const [fullStatus, setFullStatus] = useState<"loading" | "loaded" | "failed">(
    "loading",
  );
  // Which read of the full list may still land (see `latestRead`).
  const fullReads = useRef(latestRead());
  // Whether a screen has asked for the full list: none is read before one does.
  const fullWanted = useRef(false);
  // Forgets the full list: rows gone, status back to loading (a read is due, so
  // neither "loaded" over no rows nor an old failure stays), and any read still
  // in flight cancelled so it cannot land on the next session.
  const resetFullLocations = useCallback(() => {
    fullReads.current.cancel();
    fullWanted.current = false;
    setFullLocations(null);
    setFullStatus("loading");
  }, []);
  const locations = useMemo(
    () => workspaceLocations(shortLocations, fullLocations),
    [shortLocations, fullLocations],
  );
  const [activeLocationId, setActiveLocationIdState] = useState<string | null>(
    null,
  );

  // Bound API instance — stable for as long as someone is signed in.
  const api = useMemo<Api | null>(() => {
    if (!isLoaded || !isSignedIn) return null;
    return makeApi(getPortalToken);
  }, [isLoaded, isSignedIn]);

  const claimedTenantId = session?.claimedTenantId ?? null;
  // Worked out before any request: a session signed in at another studio would
  // only be refused, so it goes straight to the screen that says so.
  const tenantRefusal = isSignedIn
    ? sessionTenantRefusal({ hostTenantId, claimedTenantId })
    : null;

  const signOutToLogin = useCallback(async () => {
    try {
      await signOutPortal();
    } finally {
      router.push("/login");
    }
  }, [router]);

  // Hydrate activeLocationId from localStorage on mount (workspace selection
  // persists across reloads — it's a fe-only concern).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const saved = window.localStorage.getItem(STORAGE_KEY_LOC);
    if (saved) setActiveLocationIdState(saved);
  }, []);

  const loadMe = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setMeFailed(false);
    try {
      // The first load's is already on its way (`early-reads.ts`); every later one is asked for here.
      const me = await api.get<AuthMePayload>("/portal/auth/me");
      const accessible = me.locations.map(l => ({
        id: l.id,
        name: l.name,
        address: l.address ?? "",
        gmapsUrl: "",
        phone: "",
        archivedAt: null as string | null,
      }));
      setCurrentStaff({
        id: me.id,
        name: me.name,
        email: me.email,
        role: me.role,
        status: me.status,
        photoUrl: me.photo_url,
      });
      setPermissions(knownPermissions(me.permissions));
      setShortLocations(accessible);
      setDenied(null);
    } catch (err) {
      const failure =
        err instanceof ApiError
          ? authFailure(err.status, err.body)
          : ({ kind: "other" } as const);

      if (failure.kind !== "other") {
        // Whichever way this went, the workspace this browser remembered was
        // the previous account's. Clearing it stops the next one inheriting it.
        if (typeof window !== "undefined") {
          window.localStorage.removeItem(STORAGE_KEY_LOC);
        }
      }
      if (failure.kind === "sign-out") {
        // The token is dead — signed out elsewhere, expired, or ended when the
        // account was archived. Forget it here too, or the login page would
        // hand the same dead token straight back.
        await signOutToLogin();
        return;
      }
      if (failure.kind === "denied") {
        setDenied({ reason: failure.reason });
        setCurrentStaff(null);
        setShortLocations([]);
        resetFullLocations();
        return;
      }
      // Network or unexpected — leave staff null and say the workspace could
      // not be loaded (`meFailed`), with Try again; a spinner that never ends
      // would not. Re-thrown errors here would crash the whole admin app. A
      // maintenance answer is the maintenance screen's to show.
      reportError(err, { scope: "workspace-auth-me" });
      if (!answeredElsewhere(err)) setMeFailed(true);
    } finally {
      setLoading(false);
    }
  }, [api, signOutToLogin, resetFullLocations]);

  // Once the session is known, fetch /auth/me — or send a signed-out visitor to
  // sign in, remembering where they were going.
  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      setLoading(false);
      setCurrentStaff(null);
      setShortLocations([]);
      resetFullLocations();
      setDenied(null);
      const next = `${pathname ?? ""}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(next)}`);
      return;
    }
    if (tenantRefusal) {
      setLoading(false);
      setCurrentStaff(null);
      setShortLocations([]);
      resetFullLocations();
      setDenied({ reason: tenantRefusal });
      return;
    }
    void loadMe();
    // `pathname` is read, not watched: moving between pages while signed out is
    // already a redirect, and re-running the load on every navigation is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, tenantRefusal, loadMe, router, resetFullLocations]);

  // For a studio admin, ALL locations (incl. archived) with every field, for the
  // few screens that need more than the staff payload's list (`useFullLocations`).
  const refreshAllLocations = useCallback(async ({ quietly = false } = {}) => {
    fullWanted.current = true;
    if (!api || !currentStaff || !runsStudio(currentStaff.role)) return;
    // Reads can overlap (a mutation refreshes while a Retry is in flight): only
    // the latest one lands, success or failure.
    const read = fullReads.current.begin();
    try {
      const data = await api.get<{ locations: LocationApiRow[] }>(
        "/portal/admin/locations",
        { include_archived: "true" },
      );
      if (!fullReads.current.isCurrent(read)) return;
      setFullLocations(data.locations.map(locationFromApi));
      setFullStatus("loaded");
    } catch (err) {
      if (!fullReads.current.isCurrent(read)) return;
      // Still reported. The short list keeps the switcher working, but it is
      // not the full list: edit, archive and restore wait for a read that works.
      setFullStatus(was => (quietly && was === "loaded" ? was : "failed"));
      reportError(err, { scope: "workspace-all-locations" });
    }
  }, [api, currentStaff]);

  // Read again with the staff member (`refresh`), once any screen has asked for it.
  useEffect(() => {
    if (fullWanted.current) void refreshAllLocations();
  }, [refreshAllLocations]);

  // A screen that needs the full list has opened: one already held stays up
  // while it is read again.
  const latestRefresh = useRef(refreshAllLocations);
  useEffect(() => {
    latestRefresh.current = refreshAllLocations;
  });
  const openFullLocations = useCallback(() => void latestRefresh.current({ quietly: true }), []);

  const retryLocations = useCallback(async () => {
    setFullStatus("loading");
    await refreshAllLocations();
  }, [refreshAllLocations]);

  const locationsStatus: FullListStatus =
    currentStaff && runsStudio(currentStaff.role) ? fullStatus : "idle";
  const manageableLocations = useMemo(
    () => locationsToManage(locationsStatus, fullLocations),
    [locationsStatus, fullLocations],
  );

  const accessibleLocations = useMemo(() => {
    if (!currentStaff) return [];
    // Every staff member works across all of the studio's active locations —
    // matches the BE /auth/me rule. Location grants do not narrow it.
    return locations.filter(l => !l.archivedAt);
  }, [locations, currentStaff]);

  // Keep activeLocationId valid as accessible locations change.
  useEffect(() => {
    if (loading) return;
    // Judged on the value as it stands, not as this render saw it: a link's
    // `?location=` (LocationParamSync) may have switched it a moment ago, in the
    // same commit, and on a browser that has none saved that must not be undone.
    const fallback = accessibleLocations[0]?.id ?? null;
    const keep = (id: string | null) => (accessibleLocations.some(l => l.id === id) ? id : fallback);
    setActiveLocationIdState(keep);
    if (typeof window !== "undefined") {
      const next = keep(window.localStorage.getItem(STORAGE_KEY_LOC));
      if (next) window.localStorage.setItem(STORAGE_KEY_LOC, next);
      else window.localStorage.removeItem(STORAGE_KEY_LOC);
      if (accessibleLocations.length > 0) {
        window.localStorage.setItem(STORAGE_KEY_SEVERAL, accessibleLocations.length > 1 ? "1" : "0");
      }
    }
  }, [loading, accessibleLocations, activeLocationId]);

  const setActiveLocationId = useCallback((id: string) => {
    // What is on its way was asked for at the location just left.
    dropEarlyReads();
    setActiveLocationIdState(id);
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY_LOC, id);
    }
  }, []);

  // Mutations — round-trip via API, then refresh state from server.
  const addLocation = useCallback(
    async (loc: Location) => {
      if (!api) return;
      await api.post("/portal/admin/locations", {
        name: loc.name,
        address: loc.address || null,
        gmaps_url: loc.gmapsUrl || null,
        phone: loc.phone || null,
      });
      await refreshAllLocations();
    },
    [api, refreshAllLocations],
  );

  const updateLocation = useCallback(
    async (loc: Location) => {
      if (!api) return;
      // The second guard: a row the full list did not give has a blank phone
      // and Maps link that would be saved over the real ones.
      assertLoadedInFull(fullLocations, locationsStatus, loc);
      await api.patch(`/portal/admin/locations/${loc.id}`, {
        name: loc.name,
        address: loc.address || null,
        gmaps_url: loc.gmapsUrl || null,
        phone: loc.phone || null,
      });
      await refreshAllLocations();
    },
    [api, fullLocations, locationsStatus, refreshAllLocations],
  );

  // Story 133: name what archiving strands before it happens. Here rather than
  // in the pages so both archive buttons (this dialog and the Locations page)
  // warn identically. Returns false when the admin backs out.
  const archiveLocation = useCallback(
    async (id: string) => {
      if (!api) return false;
      const name = locations.find(l => l.id === id)?.name ?? "this location";
      const ask = confirmOnThisPage();
      // The warning is informational: a count that can't be read does not block
      // archiving, but it is said so, never taken as 0 (no one stranded).
      const agreed = await confirmArchive(
        () => api.get<{ count: number }>(`/portal/admin/locations/${id}/live-unlimited-count`),
        name,
        question => ask({ title: `Archive ${name}?`, body: question, action: "Archive" }),
      );
      if (!agreed) return false;
      await api.post(`/portal/admin/locations/${id}/archive`);
      await refreshAllLocations();
      return true;
    },
    [api, locations, refreshAllLocations],
  );

  const restoreLocation = useCallback(
    async (id: string) => {
      if (!api) return;
      await api.post(`/portal/admin/locations/${id}/unarchive`);
      await refreshAllLocations();
    },
    [api, refreshAllLocations],
  );

  // The way out of a refusal that was never about the account: a suspended
  // studio can reopen without the session changing.
  const retryAfterDenial = useCallback(() => {
    setDenied(null);
    void loadMe();
  }, [loadMe]);

  // Compat no-ops (real auth is the staff session; the DevRoleSwitcher was a v0
  // affordance only).
  const switchStaff = useCallback(() => {}, []);
  const updateStaffGrants = useCallback(() => {}, []);

  const setOwnPhoto = useCallback((photoUrl: string | null) => {
    setCurrentStaff(staff => (staff ? { ...staff, photoUrl } : staff));
  }, []);

  const activeLocation = useMemo(
    () => accessibleLocations.find(l => l.id === activeLocationId) ?? null,
    [accessibleLocations, activeLocationId],
  );

  const may = useCallback(
    (key: InstructorPermission) =>
      mayDo(currentStaff ? { role: currentStaff.role, permissions } : null, key),
    [currentStaff, permissions],
  );

  // Held between renders: this provider draws again on every navigation, and a
  // new object each time would draw every page, menu and bell again with it.
  const value = useMemo<WorkspaceContextValue>(
    () => ({
      loading,
      meFailed,
      currentStaff,
      role: currentStaff?.role ?? null,
      permissions,
      may,
      locations,
      manageableLocations,
      locationsStatus,
      openFullLocations,
      retryLocations,
      accessibleLocations,
      activeLocation,
      activeLocationId,
      setActiveLocationId,
      addLocation,
      updateLocation,
      archiveLocation,
      restoreLocation,
      switchStaff,
      updateStaffGrants,
      allStaff: currentStaff ? [currentStaff] : [],
      api,
      refresh: loadMe,
      setOwnPhoto,
    }),
    [
      loading,
      meFailed,
      currentStaff,
      permissions,
      may,
      locations,
      manageableLocations,
      locationsStatus,
      openFullLocations,
      retryLocations,
      accessibleLocations,
      activeLocation,
      activeLocationId,
      setActiveLocationId,
      addLocation,
      updateLocation,
      archiveLocation,
      restoreLocation,
      switchStaff,
      updateStaffGrants,
      api,
      loadMe,
      setOwnPhoto,
    ],
  );

  // Replaces the shell rather than rendering inside it: every page under this
  // provider assumes a staff row, and there isn't one.
  if (denied) {
    return (
      <AccessDenied
        email={session?.email ?? null}
        reason={denied.reason}
        onRetry={retryAfterDenial}
        onSignOut={signOutToLogin}
      />
    );
  }

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

/**
 * For a screen that lists, edits or names archived locations: has the full list
 * read as it opens. Nothing else does, so the other pages are spared the request.
 */
export function useFullLocations(): void {
  const { openFullLocations } = useWorkspace();
  useEffect(() => openFullLocations(), [openFullLocations]);
}

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx)
    throw new Error("useWorkspace must be used within WorkspaceProvider");
  return ctx;
}
