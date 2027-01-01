"use client";
import { useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { cn } from "@/lib/utils";

/**
 * A panel over the page, which dims and stops scrolling behind it. On a phone it
 * rises from the foot of the screen. Wider, it slides in from the right
 * (`side`), or sits in the middle (`center`). For something to look at or work
 * through; a form that could lose what was typed is a `Dialog`.
 *
 * Render it only while it is open.
 */
export function Sheet({
  title,
  onClose,
  placement = "side",
  children,
  testId,
}: {
  title: string;
  onClose: () => void;
  placement?: "side" | "center";
  children: ReactNode;
  testId?: string;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useModalFocus(panel, { onEscape: onClose });
  return createPortal(
    <div
      className={cn(
        "fixed inset-0 z-50 flex items-end",
        placement === "side" ? "sm:items-stretch sm:justify-end" : "sm:items-center sm:justify-center sm:p-4",
      )}
    >
      <div className="absolute inset-0 bg-overlay animate-fade-in" onClick={onClose} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId}
        className={cn(
          "relative max-h-[88dvh] w-full overflow-y-auto overscroll-contain rounded-t-xl bg-card px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-modal outline-none animate-fade-up motion-reduce:animate-none sm:px-6 sm:pt-5",
          placement === "side"
            ? "sm:h-full sm:max-h-none sm:w-[380px] sm:rounded-l-xl sm:rounded-r-none sm:pr-[max(1.5rem,env(safe-area-inset-right))]"
            : "sm:max-h-[92dvh] sm:w-[440px] sm:rounded-xl",
        )}
      >
        <div className="flex min-h-[44px] items-center justify-between gap-3">
          <h2 id={titleId} className="min-w-0 break-words text-base font-semibold text-ink">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="-mr-2 inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-md text-muted hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X aria-hidden className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
