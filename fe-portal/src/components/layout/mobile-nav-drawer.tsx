"use client";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Menu, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";

interface NavContents {
  brand: React.ReactNode;
  /** Kept in view above the links, which scroll under it, as in `SidebarFrame`. */
  top?: React.ReactNode;
  /** The links, given what closes the drawer as one is followed. */
  children: (close: () => void) => React.ReactNode;
}

/** The menu button in the top bar, and the drawer of links it opens, below `lg`. */
export function MobileNavDrawer({ brand, top, children }: NavContents) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open menu"
        className="-ml-1 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink hover:bg-paper lg:hidden"
      >
        <Menu className="h-5 w-5" />
      </button>
      {open && (
        <Drawer brand={brand} top={top} onClose={() => setOpen(false)}>
          {children}
        </Drawer>
      )}
    </>
  );
}

function Drawer({ brand, top, children, onClose }: NavContents & { onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  useModalFocus(panel, { onEscape: onClose });
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  // Widened past `lg` (a tablet turned on its side) the drawer is hidden, and
  // left open it would keep the page from scrolling. A dialog opened from it would
  // go with it, and what was typed there, so it waits for that one to close:
  // `useModalFocus` marks a covered dialog `aria-hidden`.
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const wide = window.matchMedia("(min-width: 1024px)");
    const onChange = () => {
      if (wide.matches && !el.hasAttribute("aria-hidden")) close.current();
    };
    const uncovered = new MutationObserver(onChange);
    uncovered.observe(el, { attributeFilter: ["aria-hidden"] });
    wide.addEventListener("change", onChange);
    return () => {
      uncovered.disconnect();
      wide.removeEventListener("change", onChange);
    };
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="absolute inset-0 bg-overlay animate-fade-in" onClick={onClose} aria-hidden="true" />
      <aside
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        tabIndex={-1}
        className="absolute left-0 top-0 bottom-0 flex w-[280px] max-w-[85vw] flex-col bg-card pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] shadow-modal outline-none"
      >
        <div className="flex items-center justify-between border-b border-border pr-2">
          {brand}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="inline-flex items-center justify-center rounded-md p-2.5 text-muted hover:bg-paper hover:text-ink"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        {top && <div className="shrink-0 px-2.5 pb-1 pt-2.5">{top}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto">{children(onClose)}</div>
      </aside>
    </div>,
    document.body,
  );
}
