"use client";
import { useSyncExternalStore } from "react";
import { whenPageIsQuiet } from "@/lib/page-quiet";

let opened = false;
let asked = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!asked) {
    asked = true;
    whenPageIsQuiet(() => {
      opened = true;
      listeners.forEach((told) => told());
    });
  }
  return () => listeners.delete(listener);
}

/** True, for good, from when the page this tab opened on first has what it came for. */
export function usePageOpened(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => opened,
    () => false,
  );
}
