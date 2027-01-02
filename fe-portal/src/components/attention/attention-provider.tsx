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
import { usePathname } from "next/navigation";
import { answeredElsewhere, reportableFailure } from "@/lib/failed-read";
import { whenPageIsQuiet } from "@/lib/page-quiet";
import { reportError } from "@/lib/report-error";
import { runsStudio } from "@/lib/staff-role";
import { useWorkspace } from "@/lib/workspace-context";
import {
  heldSummary,
  summaryUnchecked,
  type AttentionSummary,
  type HeldSummary,
} from "@/lib/attention";

/** How often the counts are re-read while the tab is in front. */
const POLL_MS = 60_000;
/** The tab's "visible" and "focus" events this close together are one return to it. */
const SAME_RETURN_MS = 500;

interface AttentionValue {
  summary: AttentionSummary | null;
  /** The bubble's number: the rows of the To do tab. Unread Updates are a dot, not part of it. */
  total: number;
  /** The menu's counts: an admin's at the active location, an instructor's at every one. */
  byGroup: AttentionSummary["by_group"];
  /**
   * The counts could not be read and there is no earlier answer to keep up. The
   * number is then unknown, not 0: the bell says so and no count is drawn.
   */
  unchecked: boolean;
  /** Re-read the counts now, and the panel if it is open (after it is used, or an item is resolved). */
  refresh: () => void;
  /**
   * How many times `refresh` was called. An open panel reads again when it
   * moves: work done can change a row while leaving every count as it was. It
   * is held here, not in the panel, because a toast's Undo outlives the panel
   * it came from and must reach the one open now.
   */
  refreshes: number;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
}

const EMPTY: AttentionValue = {
  summary: null,
  total: 0,
  byGroup: {},
  unchecked: false,
  refresh: () => {},
  refreshes: 0,
  panelOpen: false,
  setPanelOpen: () => {},
};

const AttentionContext = createContext<AttentionValue>(EMPTY);

/**
 * One reader of `/portal/attention/summary` per shell, above the sidebar, the
 * mobile drawer and the top bar, so all of them show one number from one fetch.
 *
 * It reads on mount, every minute while the tab is visible, when the tab comes
 * back into view or focus, and on every route change; and again when the
 * workspace changes, since `by_group` follows it. The panel opens only when
 * staff open it from the bell; a sign-in or reload never opens it.
 */
export function AttentionProvider({ children }: { children: ReactNode }) {
  const { api, currentStaff, activeLocationId, accessibleLocations } = useWorkspace();
  // An instructor's pages cover every location at once, so their counts do too.
  const locationId = runsStudio(currentStaff?.role) ? activeLocationId : null;
  const pathname = usePathname();
  // The summary is held with the workspace it was read for: another workspace's
  // counts are never shown for this one (`heldSummary`).
  const [held, setHeld] = useState<HeldSummary | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  // The workspace whose last read failed, or null once a read lands.
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const key = locationId ?? "";
  const summary = heldSummary(held, key);
  // The latest request wins: a slow answer for the workspace just left must not overwrite this one.
  const latest = useRef(0);

  // A browser that remembers no location is given the first one a moment after
  // the staff member loads. Reading before then would only be done over.
  const choosingLocation =
    runsStudio(currentStaff?.role) && !activeLocationId && accessibleLocations.length > 0;
  const signedIn = Boolean(api && currentStaff) && !choosingLocation;

  const read = useCallback(async () => {
    if (!api || !currentStaff) return;
    const mine = ++latest.current;
    try {
      const res = await api.get<AttentionSummary>(
        "/portal/attention/summary",
        locationId ? { location_id: locationId } : undefined,
      );
      if (mine !== latest.current) return;
      setHeld({ key: locationId ?? "", summary: res });
      setFailedKey(null);
    } catch (err) {
      // A missed poll leaves the last number up; the next one tries again. With
      // no number yet, the bell says it could not check rather than showing none.
      if (reportableFailure(err)) reportError(err, { scope: "attention-summary" });
      if (mine === latest.current && !answeredElsewhere(err)) setFailedKey(locationId ?? "");
    }
  }, [api, currentStaff, locationId]);

  // On mount, when the workspace changes, and on every route change: once the page
  // has its own answers, which this read, the heaviest of them, used to hold up.
  // `refresh`, after something was done, never waits.
  useEffect(() => {
    if (!signedIn) return;
    return whenPageIsQuiet(() => void read());
  }, [signedIn, read, pathname]);

  // Every minute while visible; on return to the tab or focus.
  useEffect(() => {
    if (!signedIn) return;
    // Coming back to a tab is both events at once: one read answers them.
    let asked = 0;
    const tick = () => {
      if (document.hidden || Date.now() - asked < SAME_RETURN_MS) return;
      asked = Date.now();
      void read();
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, [signedIn, read]);

  // Always the read for the workspace in front, even called from something made
  // before a switch (a toast's Undo): its answer would be for the one just left.
  const current = useRef(read);
  useEffect(() => {
    current.current = read;
  }, [read]);
  const [refreshes, setRefreshes] = useState(0);
  const refresh = useCallback(() => {
    setRefreshes((n) => n + 1);
    void current.current();
  }, []);

  const value = useMemo<AttentionValue>(
    () => ({
      summary,
      total: summary?.total ?? 0,
      byGroup: summary?.by_group ?? {},
      unchecked: summaryUnchecked(held, key, failedKey),
      refresh,
      refreshes,
      panelOpen,
      setPanelOpen,
    }),
    [summary, held, key, failedKey, refresh, refreshes, panelOpen],
  );

  return <AttentionContext.Provider value={value}>{children}</AttentionContext.Provider>;
}

export function useAttention(): AttentionValue {
  return useContext(AttentionContext);
}
