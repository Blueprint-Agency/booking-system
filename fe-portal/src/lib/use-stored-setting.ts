"use client";
import { useCallback, useSyncExternalStore } from "react";

type Area = "local" | "session";

const CHANGE_EVENT = "portal:stored-setting";

/** What could not be stored (private mode, blocked storage), kept for this page. */
const unstored = new Map<string, string>();

function read(key: string, area: Area): string | null {
  const held = unstored.get(key);
  if (held !== undefined) return held;
  try {
    return (area === "local" ? window.localStorage : window.sessionStorage).getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, area: Area, value: string) {
  try {
    (area === "local" ? window.localStorage : window.sessionStorage).setItem(key, value);
    unstored.delete(key);
  } catch {
    unstored.set(key, value);
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  // Another tab changing a "local" one follows along.
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/**
 * A small choice about this screen, kept in the browser: "local" for every tab
 * from now on, "session" for this tab alone. Null until something is chosen,
 * and always while the server draws the page and through hydration.
 */
export function useStoredSetting(
  key: string,
  area: Area,
): [value: string | null, set: (value: string) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => read(key, area),
    () => null,
  );
  const set = useCallback((next: string) => write(key, area, next), [key, area]);
  return [value, set];
}
