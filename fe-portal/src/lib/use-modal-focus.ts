"use client";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { tabTarget } from "@/lib/modal-focus";

interface OpenModal {
  el: HTMLElement;
  /** Where focus goes on close: the first of these still on the page. */
  openers: HTMLElement[];
  onEscape: () => void;
  traps: () => boolean;
}

/** Every open dialog and drawer, the topmost last. Only that one answers the keyboard. */
const stack: OpenModal[] = [];

let scrollLocks = 0;
let overflowBefore = "";

// Counted, so closing one of two stacked dialogs leaves the page behind locked.
function lockScroll() {
  if (scrollLocks++ > 0) return;
  overflowBefore = document.body.style.overflow;
  document.body.style.overflow = "hidden";
}

function unlockScroll() {
  if (--scrollLocks === 0) document.body.style.overflow = overflowBefore;
}

const TAB_STOPS =
  "a[href], area[href], button, input, select, textarea, iframe, summary, audio[controls], video[controls], [contenteditable='true'], [tabindex]";

function tabStops(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(TAB_STOPS)].filter((stop) => {
    if (stop.tabIndex < 0 || stop.matches(":disabled") || stop.getClientRects().length === 0) return false;
    // Laid out but not to be seen, as the links of a closed menu group are: Tab skips it.
    if (getComputedStyle(stop).visibility !== "visible") return false;
    // A radio group is one stop: its chosen option.
    if (stop instanceof HTMLInputElement && stop.type === "radio" && stop.name && !stop.checked) {
      return !el.querySelector(`input[type="radio"][name="${CSS.escape(stop.name)}"]:checked`);
    }
    return true;
  });
}

function onKeyDown(e: KeyboardEvent) {
  const top = stack.at(-1);
  if (!top || e.isComposing) return;
  if (e.key === "Escape") {
    // Held down, it would close a dialog and then the one beneath it.
    if (!e.repeat && !e.defaultPrevented) top.onEscape();
    return;
  }
  if (e.key !== "Tab" || !top.traps()) return;
  const stops = tabStops(top.el);
  if (stops.length === 0) {
    e.preventDefault();
    top.el.focus();
    return;
  }
  const active = document.activeElement;
  const index = stops.indexOf(active as HTMLElement);
  const at =
    index >= 0 ? index : active === top.el ? "container" : top.el.contains(active) ? "inside" : "outside";
  const target = tabTarget(stops.length, at, e.shiftKey);
  if (target === null) return;
  e.preventDefault();
  stops[target].focus();
}

/** A dialog with another over it is hidden from a screen reader, as it is covered for everyone else. */
function hideCovered() {
  stack.forEach((modal, i) => {
    if (i < stack.length - 1) modal.el.setAttribute("aria-hidden", "true");
    else modal.el.removeAttribute("aria-hidden");
  });
}

function focusOn(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/**
 * What has focus as a dialog opens. When that is inside another dialog, that
 * one's openers follow it: a picker that closes as it opens a form takes its
 * own button with it, and focus then belongs on what opened the picker.
 */
function currentOpeners(): HTMLElement[] {
  if (typeof document === "undefined") return [];
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return [];
  return [active, ...(stack.find((m) => m.el.contains(active))?.openers ?? [])];
}

/** The `id` of the tab whose panel `el` is in. */
const tabIdOf = (el: HTMLElement) => el.closest("[role=tabpanel]")?.getAttribute("aria-labelledby") ?? "";

/**
 * Remembers where focus is, and answers a function that puts it somewhere near
 * if it has been lost by then: what had it was removed by its own action, as a
 * request's row is once it is cancelled, or was off while that ran. In order:
 * back where it was, what opened the dialog it was in, the tab its list is
 * under, the page's name. Focus that is anywhere, or a page since left, is left
 * alone.
 */
export function keepFocus(held: HTMLElement[] = currentOpeners()): () => void {
  if (held.length === 0) return () => {};
  const page = window.location.pathname;
  // By `id`: the page may be drawn anew meanwhile, tabs and all.
  const tabIds = held.map(tabIdOf);
  const restore = () => {
    if (window.location.pathname !== page) return;
    if (!document.activeElement || document.activeElement === document.body) {
      const open = stack.at(-1)?.el;
      const reach = (el: HTMLElement | null) => !!el && (!open || open.contains(el));
      if (!held.some((el) => reach(el) && focusOn(el))) {
        // Off while its save runs: Tab still goes on from there, so it is waited for.
        const off = held.find((el) => el.isConnected && reach(el) && el.matches(":disabled"));
        if (off) return onceChanged(off, restore);
        if (tabIds.some((id) => reach(document.getElementById(id)) && focusOn(document.getElementById(id)!))) return;
        const last = open ?? document.querySelector<HTMLElement>("main h1");
        if (last) focusOn(last);
      }
    }
    const now = held.find((el) => el === document.activeElement);
    if (now) onceChanged(now, restore);
  };
  // Once what the action changed has been drawn.
  return () => void requestAnimationFrame(() => requestAnimationFrame(restore));
}

/** How long a save, and reading its list again, may take. */
const SETTLE_MS = 5_000;

/** Calls `then` if `el` shortly leaves the page, as a row's button does when its list is next read, or is no longer off. */
function onceChanged(el: HTMLElement, then: () => void) {
  const wasOff = el.matches(":disabled");
  const observer = new MutationObserver(() => {
    if (el.isConnected && !(wasOff && !el.matches(":disabled"))) return;
    stop();
    then();
  });
  const timer = setTimeout(() => observer.disconnect(), SETTLE_MS);
  const stop = () => {
    clearTimeout(timer);
    observer.disconnect();
  };
  observer.observe(document.body, { childList: true, subtree: true, attributes: wasOff, attributeFilter: wasOff ? ["disabled"] : undefined });
}

/**
 * The keyboard and scroll behaviour of an open dialog or drawer. Call it from a
 * component that is mounted only while the dialog is open, with a ref to the
 * `role="dialog"` element, which needs `tabIndex={-1}`.
 *
 * Focus moves in on open: to a child with `autoFocus`, else to the dialog
 * itself, so a screen reader says its title. Tab stays inside, Escape calls
 * `onEscape`, and focus goes back to the opener on close, or near it when that
 * has gone (`keepFocus`). With dialogs stacked,
 * only the topmost does any of this.
 */
export function useModalFocus(
  container: RefObject<HTMLElement | null>,
  options: {
    onEscape: () => void;
    /** Whether Tab stays inside just now. Always, unless given. */
    traps?: () => boolean;
    /** Whether the page behind stops scrolling. It does, unless told not to. */
    locksScroll?: boolean;
    /** Where focus returns to, when that is not what had it as this opened. */
    returnFocusTo?: RefObject<HTMLElement | null>;
    /** True to leave focus where the closing press put it. */
    leavesFocus?: () => boolean;
  },
) {
  const [openers] = useState(currentOpeners);
  const [restore] = useState(() => keepFocus(openers));
  // Callers pass new functions every render. Reading them from here keeps the
  // effect below to one run per opening, so focus never moves as someone types.
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  // What had focus as the effect was torn down. Strict Mode sets it up twice.
  const resume = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const { returnFocusTo, locksScroll = true } = latest.current;
    const opener = returnFocusTo?.current;
    const modal: OpenModal = {
      el,
      openers: opener ? [opener] : openers,
      onEscape: () => latest.current.onEscape(),
      traps: () => latest.current.traps?.() ?? true,
    };
    if (!el.contains(document.activeElement) && !(resume.current && focusOn(resume.current))) focusOn(el);
    if (stack.length === 0) window.addEventListener("keydown", onKeyDown);
    stack.push(modal);
    hideCovered();
    if (locksScroll) lockScroll();

    return () => {
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && el.contains(active);
      resume.current = inside ? active : null;
      stack.splice(stack.indexOf(modal), 1);
      el.removeAttribute("aria-hidden");
      hideCovered();
      if (stack.length === 0) window.removeEventListener("keydown", onKeyDown);
      if (locksScroll) unlockScroll();
      // Focus that has already gone somewhere else (another dialog, a field
      // pressed on the page) stays there.
      if ((!inside && active && active !== document.body) || latest.current.leavesFocus?.()) return;
      // The opener may be on its way out with the dialog, or off until a save answers.
      restore();
      if (modal.openers.some(focusOn)) return;
      const beneath = stack.at(-1);
      if (beneath) focusOn(beneath.el);
    };
  }, [container, openers, restore]);
}
