"use client";

import { useEffect, useSyncExternalStore } from "react";

/**
 * How many parts of the page are waiting on data right now. The app shows one
 * centred spinner (`AppLoader`) while this is above zero, however many sections
 * are loading at once — never a spinner per section, and never skeletons.
 */
let holds = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The same outside React: `listener` is told of every change until `unsubscribe` is called. */
export function onLoadingChange(listener: () => void): { unsubscribe: () => void; loading: () => boolean } {
  return { unsubscribe: subscribe(listener), loading: () => holds > 0 };
}

/** Whether anything on the page is loading. */
export function useAnythingLoading(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => holds > 0,
    () => false,
  );
}

/** Keep the spinner up while `active` is true and this component is mounted. */
export function useHoldLoader(active = true): void {
  useEffect(() => {
    if (!active) return;
    holds += 1;
    emit();
    return () => {
      holds -= 1;
      emit();
    };
  }, [active]);
}
