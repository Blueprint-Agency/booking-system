"use client";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useModalFocus } from "@/lib/use-modal-focus";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { useHeldWhilePressed, useRevealError } from "./form-actions";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  children: React.ReactNode;
  className?: string;
  /**
   * Whether closing would lose something, so the X, Escape and the backdrop ask
   * first. Left out, the dialog works it out: true once anyone has typed or
   * picked something in it. Pass `false` for a dialog whose fields hold nothing
   * to lose (a search, a typed confirmation), or a condition when what is
   * edited is not a form field (a row of buttons). The caller's own Cancel and
   * a save close without asking.
   */
  dirty?: boolean;
  /**
   * Whether a save is on its way. Until it answers, the X, Escape and the
   * backdrop do nothing: closing could not stop it, and would say nothing had
   * been saved.
   */
  busy?: boolean;
}

export function Dialog({ open, ...props }: DialogProps) {
  if (!open || typeof document === "undefined") return null;
  return <OpenDialog {...props} />;
}

/** Mounted only while open, so what was typed and what had focus belong to one opening. */
function OpenDialog({
  onOpenChange,
  title,
  description,
  children,
  className,
  dirty,
  busy = false,
}: Omit<DialogProps, "open">) {
  // The title and description name the dialog for a screen reader, as a
  // labelled heading would; without them every portal dialog reads "dialog".
  const titleId = useId();
  const descriptionId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // Marks the body once it has to scroll: on a phone its footer then stays in view.
  useEffect(() => {
    const box = scroller.current;
    if (!box || !content.current) return;
    const observer = new ResizeObserver(() => box.toggleAttribute("data-scrolls", box.scrollHeight > box.clientHeight));
    observer.observe(box);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  const [touched, setTouched] = useState(false);
  const [asking, setAsking] = useState(false);
  // Too late to discard anything, and the question must not come back after.
  if (busy && asking) setAsking(false);

  function requestClose() {
    if (busy) return;
    if (dirty ?? touched) setAsking(true);
    else onOpenChange(false);
  }
  useModalFocus(panel, { onEscape: requestClose });

  return (
    <>
      {createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 animate-fade-in sm:p-4">
          <div className="absolute inset-0 bg-overlay" onClick={requestClose} aria-hidden="true" />
          <div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-labelledby={title ? titleId : undefined}
            aria-describedby={description ? descriptionId : undefined}
            tabIndex={-1}
            // A dialog opened from inside this one is elsewhere in the document,
            // but React still passes its events up to here.
            onChange={(e) => {
              if (e.currentTarget.contains(e.target as Node)) setTouched(true);
            }}
            // dvh, not vh: on mobile Safari the URL bar eats into vh, so a vh-sized
            // dialog puts its own footer under the browser chrome. The inset comes off
            // twice because the dialog is centred: once for each end.
            className={cn(
              "relative flex max-h-[calc(100dvh-1.5rem-2*env(safe-area-inset-bottom))] w-full max-w-lg flex-col rounded-xl bg-card shadow-modal outline-none animate-fade-up sm:max-h-[calc(100dvh-2rem-2*env(safe-area-inset-bottom))]",
              className
            )}
          >
            <button
              type="button"
              onClick={requestClose}
              disabled={busy}
              aria-label="Close"
              className="absolute right-1.5 top-1.5 inline-flex items-center justify-center rounded-md p-3 text-muted hover:bg-paper hover:text-ink disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:right-2 sm:top-2 sm:p-2"
            >
              <X className="h-4 w-4" />
            </button>
            {(title || description) && (
              // pr-10 keeps the heading clear of the close button on a narrow screen.
              <div className="px-4 pr-12 pt-4 md:px-6 md:pt-6">
                {title && <h2 id={titleId} className="break-words text-base font-semibold text-ink">{title}</h2>}
                {description && <p id={descriptionId} className="mt-1 break-words text-sm text-muted">{description}</p>}
              </div>
            )}
            <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 pt-3 md:px-6 md:pb-6 md:pt-4">
              <div ref={content}>{children}</div>
            </div>
          </div>
        </div>,
        document.body
      )}
      <DiscardChangesDialog
        open={asking}
        onKeep={() => setAsking(false)}
        onDiscard={() => {
          setAsking(false);
          onOpenChange(false);
        }}
      />
    </>
  );
}

/** "Discard changes?", asked before unsaved work is thrown away. */
export function DiscardChangesDialog({
  open,
  onKeep,
  onDiscard,
}: {
  open: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onKeep()}
      title="Discard changes?"
      description="What you changed here hasn't been saved."
      className="max-w-md"
    >
      <DialogFooter className="mt-0">
        <Button type="button" variant="ghost" onClick={onKeep} autoFocus>
          Keep editing
        </Button>
        <Button type="button" variant="danger" onClick={onDiscard}>
          Discard
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function DialogFooter({ children, className }: { children: React.ReactNode; className?: string }) {
  const footer = useRef<HTMLDivElement>(null);
  useRevealError(footer);
  useHeldWhilePressed(footer);
  // Stacked and full-width on a phone (primary action on top, thumb-reachable),
  // right-aligned inline from sm up. On a phone, in a dialog long enough to
  // scroll, it stays at the foot (`globals.css`).
  return (
    <div
      ref={footer}
      data-pinned-footer
      className={cn(
        "mt-4 flex flex-col-reverse gap-3 sm:flex-row sm:gap-2 md:mt-6 sm:justify-end [&>*]:w-full sm:[&>*]:w-auto",
        className
      )}
    >
      {children}
    </div>
  );
}
