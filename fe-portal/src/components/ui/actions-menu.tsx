"use client";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MoreVertical } from "lucide-react";
import { cn } from "@/lib/utils";

export interface MenuAction {
  key: string;
  label: string;
  danger?: boolean;
  /** Where it goes, for an action that is a link (`tel:`, `mailto:`). */
  href?: string;
  onSelect?: () => void;
}

/** Room a menu keeps from the foot of the screen: the instructor's tab bar is there on a phone. */
const FOOT = 72;

/**
 * The three-dot menu on a row. Opening it puts focus on the first action; the
 * arrow keys move, Escape closes. Focus goes back to the button before an
 * action runs, so a dialog it opens returns there when it closes.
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
  /** Opens above its button when the screen ends before it would. */
  const [upward, setUpward] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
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

  useLayoutEffect(() => {
    if (!open || !menu.current || !button.current) return;
    const at = button.current.getBoundingClientRect();
    const height = menu.current.offsetHeight;
    setUpward(at.bottom + height > window.innerHeight - FOOT && at.top > height);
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
          "flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent max-sm:h-[44px] max-sm:w-[44px]",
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
          onKeyDown={onKeyDown}
          className={cn(
            "absolute right-0 z-20 w-56 max-w-[calc(100vw-2.5rem)] rounded-lg border border-border bg-card p-1 shadow-modal",
            upward ? "bottom-full mb-1" : "top-full mt-1",
          )}
        >
          {actions.map((a) => {
            const item = {
              role: "menuitem",
              tabIndex: -1,
              onClick: () => {
                close();
                a.onSelect?.();
              },
              className: cn(
                "block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-paper focus-visible:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent max-sm:min-h-[44px]",
                a.href && "flex items-center text-ink pointer-coarse:min-h-tap",
                a.danger && "text-error",
              ),
            };
            return a.href ? (
              <a key={a.key} href={a.href} {...item}>
                {a.label}
              </a>
            ) : (
              <button key={a.key} type="button" {...item}>
                {a.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
