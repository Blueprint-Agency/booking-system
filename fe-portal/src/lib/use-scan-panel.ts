"use client";
import { useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { isScanView } from "@/lib/check-in";

/**
 * Whether the scan panel is open, kept in the address (`view=scan`): a link can
 * open it, and on a phone the Back gesture closes it.
 */
export function useScanPanel(): { open: boolean; openScan: () => void; closeScan: () => void } {
  const open = isScanView(useSearchParams());
  /** Opened from this page, so the browser's Back leads to it closed. */
  const openedHere = useRef(false);
  useEffect(() => {
    if (!open) openedHere.current = false;
  }, [open]);

  const at = (scan: boolean) => {
    const url = new URL(window.location.href);
    if (scan) url.searchParams.set("view", "scan");
    else url.searchParams.delete("view");
    return url;
  };
  return {
    open,
    openScan: () => {
      openedHere.current = true;
      window.history.pushState(null, "", at(true));
    },
    closeScan: () => {
      if (openedHere.current) window.history.back();
      else window.history.replaceState(null, "", at(false));
    },
  };
}
