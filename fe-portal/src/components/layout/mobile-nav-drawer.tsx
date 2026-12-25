"use client";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Menu, X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";

interface NavContents {
  brand: React.ReactNode;
  /** The links, given what closes the drawer as one is followed. */
  children: (close: () => void) => React.ReactNode;
}

/** The menu button in the top bar, and the drawer of links it opens, below `lg`. */
export function MobileNavDrawer({ brand, children }: NavContents) {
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
        <Drawer brand={brand} onClose={() => setOpen(false)}>
          {children}
        </Drawer>
      )}
    </>
  );
}

function Drawer({ brand, children, onClose }: NavContents & { onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  useModalFocus(panel, {
    onEscape: onClose,
    // Widened past `lg` with it open, there is no drawer on screen to stay in.
    traps: () => !window.matchMedia("(min-width: 1024px)").matches,
  });
  return createPortal(
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="absolute inset-0 bg-overlay animate-fade-in" onClick={onClose} aria-hidden="true" />
      <aside
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        tabIndex={-1}
        className="absolute left-0 top-0 bottom-0 flex w-[280px] max-w-[85vw] flex-col bg-card shadow-modal outline-none"
      >
        <div className="flex items-center justify-between border-b border-border pr-2">
          {brand}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="rounded-md p-2.5 text-muted hover:bg-paper hover:text-ink"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto">{children(onClose)}</div>
      </aside>
    </div>,
    document.body,
  );
}
