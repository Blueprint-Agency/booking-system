"use client";
import { useEffect, useRef, type RefObject } from "react";

/**
 * While `open`, a press or the focus landing outside `ref` closes what it holds,
 * and so does Escape. `ref` wraps the button that opened it too: Escape from
 * inside puts the focus back on that button, its first, rather than losing it
 * with what closes. That Escape is spent: a drawer or dialog this sits in stays
 * open (`use-modal-focus.ts`).
 */
export function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (!open) return;
    const onElsewhere = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) latest.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (ref.current?.contains(document.activeElement)) ref.current.querySelector("button")?.focus();
      latest.current();
    };
    document.addEventListener("pointerdown", onElsewhere);
    document.addEventListener("focusin", onElsewhere);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onElsewhere);
      document.removeEventListener("focusin", onElsewhere);
      document.removeEventListener("keydown", onKey);
    };
  }, [ref, open]);
}
