"use client";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/utils";

/** Where `globals.css` pins a form's actions and a long dialog's footer. */
const PHONE = "(max-width: 767px)";

/**
 * Keeps an error shown just above a pinned bar from sitting behind it: brought
 * into view when it appears, and again on a press in the bar, since the same
 * refusal can come back without anything changing on screen. What is already
 * there when the bar is first drawn is left where it is, so a dialog never
 * opens scrolled down.
 */
export function useRevealError(bar: RefObject<HTMLElement | null>) {
  /** Undefined until the first draw. */
  const shown = useRef<Element | null | undefined>(undefined);

  function errorAbove(): Element | null {
    const above = bar.current?.previousElementSibling;
    return above?.matches('[role="alert"], .text-error') ? above : null;
  }
  function reveal(error: Element | null) {
    if (error && window.matchMedia(PHONE).matches) error.scrollIntoView({ block: "nearest" });
  }

  useEffect(() => {
    const error = errorAbove();
    if (shown.current !== undefined && error !== shown.current) reveal(error);
    shown.current = error;
  });

  useEffect(() => {
    const el = bar.current;
    if (!el) return;
    // After the press has done its work: a form's own check answers at once.
    const onClick = () => requestAnimationFrame(() => reveal(errorAbove()));
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
    // Both read the page as it is when they run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/**
 * A long form's main actions: Save or Create, with their Cancel or Reset. From
 * `md` up a row at the end of the form. On a phone it stays at the foot of the
 * screen while the form is scrolled, above the instructor's tab bar and the
 * home bar, and goes back to its place while a field is being typed in.
 *
 * Make it a direct child of the form (or of the card) whose actions it holds:
 * it is pinned only while that is on screen. An error goes just above it.
 */
export function FormActions({ children, className }: { children: ReactNode; className?: string }) {
  const bar = useRef<HTMLDivElement>(null);
  useRevealError(bar);
  return (
    <div ref={bar} data-pinned-actions className={cn("flex justify-end gap-2", className)}>
      {children}
    </div>
  );
}
