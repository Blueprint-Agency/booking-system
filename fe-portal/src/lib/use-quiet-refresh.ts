"use client";
import { useEffect } from "react";

/** How often an open roster is read again: the check-in desk's own pace. */
const REFRESH_MS = 60_000;

/**
 * Reads a page again behind it, so a check-in, booking or cancel made on
 * another device shows without a reload: every minute while the tab is in
 * front, and when staff come back to it. `read` must change nothing on failure.
 */
export function useQuietRefresh(read: () => Promise<void>): void {
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void read();
    };
    const timer = window.setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [read]);
}
