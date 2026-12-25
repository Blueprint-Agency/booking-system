"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DiscardChangesDialog } from "@/components/ui/dialog";
import { clickLeavesPage } from "@/lib/unsaved-changes";

/**
 * Keep a page's unsaved form from being lost without a word. While `dirty`, a
 * reload or closing the tab brings up the browser's own warning, and a link off
 * the page (the sidebar, Back to…, Cancel) asks "Discard changes?" first, then
 * carries on to where it was going.
 *
 * Render `dialog` in the page. Send a Cancel that is a button rather than a
 * link through `leave`, and call `saved` before navigating away after a save.
 *
 * The browser's Back button is not caught: the App Router offers no way to
 * hold it.
 */
export function useUnsavedChanges(dirty: boolean) {
  const router = useRouter();
  const [going, setGoing] = useState<{ go: () => void } | null>(null);
  // Set once the changes are saved or given up: the page is on its way out.
  const free = useRef(false);
  // Saved while the question was up: it must not come back at the next edit.
  if (!dirty && going) setGoing(null);

  useEffect(() => {
    free.current = false;
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!free.current) e.preventDefault();
    };
    const onClick = (e: MouseEvent) => {
      if (free.current || !(e.target instanceof Element)) return;
      const link = e.target.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      const { button, ctrlKey, metaKey, shiftKey, altKey } = e;
      const { href, target } = link;
      const click = { href, target, download: link.hasAttribute("download"), button, ctrlKey, metaKey, shiftKey, altKey };
      if (!clickLeavesPage(click, window.location.href)) return;
      e.preventDefault();
      e.stopPropagation();
      setGoing({
        go: () => {
          // Clicked again, so what the link does besides navigating still
          // happens, unless the menu it was in has closed since.
          if (link.isConnected) link.click();
          else if (new URL(href).origin === window.location.origin) router.push(href);
          else window.location.assign(href);
        },
      });
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    // On the window as the click comes down, before the link's own handler.
    window.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("click", onClick, true);
    };
  }, [dirty, router]);

  return {
    leave: (go: () => void) => {
      if (dirty) setGoing({ go });
      else go();
    },
    saved: () => {
      free.current = true;
    },
    dialog: (
      <DiscardChangesDialog
        open={dirty && going !== null}
        onKeep={() => setGoing(null)}
        onDiscard={() => {
          free.current = true;
          setGoing(null);
          going?.go();
        }}
      />
    ),
  };
}
