"use client";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MoreVertical } from "lucide-react";
import { placeList } from "@/lib/select-menu";
import { cn } from "@/lib/utils";

export interface MenuAction {
  key: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

/**
 * The three-dot menu on a row. Opening it puts focus on the first action; the
 * arrow keys move, Escape closes. Focus goes back to the button before an
 * action runs, so a dialog it opens returns there when it closes.
 *
 * The menu is in the browser's top layer, as `SelectMenu`'s list is, so neither
 * the table it is in nor a phone's tab bar cuts it off, and it opens upward
 * where there is no room below.
 */
export function ActionsMenu({
  label,
  actions,
  triggerClassName,
}: {
  label: string;
  actions: MenuAction[];
  /** On the button: to match what it sits beside. */
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  // Placed before it paints, and again whenever the page moves under it.
  useLayoutEffect(() => {
    const popup = menu.current;
    if (!open || !popup) return;
    if (popup.showPopover && !popup.matches(":popover-open")) popup.showPopover();
    const { offsetWidth: width, offsetHeight: height } = popup;
    const place = () => {
      if (!button.current) return;
      const trigger = button.current.getBoundingClientRect();
      const view = window.visualViewport;
      const at = placeList(
        // Its right edge under the button's.
        { top: trigger.top, height: trigger.height, left: trigger.right - width, width },
        { width, height },
        {
          top: view?.offsetTop ?? 0,
          left: view?.offsetLeft ?? 0,
          width: view?.width ?? window.innerWidth,
          height: view?.height ?? window.innerHeight,
        },
      );
      popup.style.top = `${at.top}px`;
      popup.style.left = `${at.left}px`;
      popup.style.maxHeight = `${at.maxHeight}px`;
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    // On the page and not the menu: a press on the menu's edge takes focus out of it.
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open]);

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Tab") {
      setOpen(false);
      return;
    }
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === "ArrowDown"
        ? (at + 1) % items.length
        : e.key === "ArrowUp"
          ? (at - 1 + items.length) % items.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    items[to]?.focus();
  }

  return (
    <div ref={root} className="relative">
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "press-area flex h-tool w-11 items-center justify-center rounded-lg text-muted hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-9 md:w-9",
          triggerClassName,
        )}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <MoreVertical className="h-4 w-4" />
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          popover="manual"
          onKeyDown={onKeyDown}
          className="fixed inset-auto z-50 m-0 h-auto w-56 max-w-[calc(100vw-2.5rem)] overflow-y-auto rounded-lg border border-border bg-card p-1 text-ink shadow-modal"
        >
          {actions.map((a) => (
            <button
              key={a.key}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                close();
                a.onSelect();
              }}
              className={cn(
                "block min-h-11 w-full rounded-sm px-3 py-2 text-left text-sm hover:bg-paper focus-visible:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent md:min-h-0",
                a.danger && "text-error",
              )}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
