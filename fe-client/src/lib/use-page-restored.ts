import { useEffect, useRef } from "react";

/** Calls `onRestored` each time `page` is shown again from the back/forward cache. Returns the way to stop. */
export function onPageRestored(page: EventTarget, onRestored: () => void): () => void {
  const shown = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) onRestored();
  };
  page.addEventListener("pageshow", shown);
  return () => page.removeEventListener("pageshow", shown);
}

/**
 * Runs `onRestored` when the member presses Back to this page and the browser
 * brings it back as they left it. A page left for the payment provider was left
 * mid-redirect, so its button would still be busy.
 */
export function usePageRestored(onRestored: () => void): void {
  const latest = useRef(onRestored);
  useEffect(() => {
    latest.current = onRestored;
  });
  useEffect(() => onPageRestored(window, () => latest.current()), []);
}
