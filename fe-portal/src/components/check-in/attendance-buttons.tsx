"use client";
// Taking a check-in back, and marking a no-show: the same two controls on the
// check-in desk and on the class page's roster.

import { useEffect, useState } from "react";
import { Check, Loader2, Undo2 } from "lucide-react";
import { Button, Dialog, DialogFooter } from "@/components/ui";
import { useWorkspace } from "@/lib/workspace-context";
import { markNoShow, markRefusal, noShowConfirmCopy } from "@/lib/attendance";
import type { CheckInAudience } from "@/lib/check-in";
import { untickConfirmCopy } from "@/lib/untick-confirm";

/** How long "Undo?" waits for its second tap before settling back to Attended. */
const UNDO_ARMED_MS = 4000;

/**
 * An attended member's button. Unmarking takes two taps on the same spot:
 * the first turns "Attended" into "Undo?", the second sends it. Tapping
 * elsewhere, or waiting, leaves them attended.
 */
export function UndoButton({
  name,
  bookingId,
  busy,
  locked,
  onUndo,
}: {
  name: string;
  bookingId: string;
  busy: boolean;
  locked: boolean;
  onUndo: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), UNDO_ARMED_MS);
    return () => window.clearTimeout(t);
  }, [armed]);

  const hintId = `undo-hint-${bookingId}`;
  return (
    <div className="relative shrink-0">
      <Button
        type="button"
        variant="secondary"
        className={`h-11 w-40 px-3 ${
          armed
            ? "border-error/40 bg-error/10 text-error hover:bg-error/15"
            : "border-sage/40 bg-sage/10 text-sage hover:bg-sage/15"
        }`}
        disabled={locked}
        onClick={() => {
          if (armed) {
            setArmed(false);
            onUndo();
          } else {
            setArmed(true);
          }
        }}
        onBlur={() => setArmed(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setArmed(false);
        }}
        data-testid="check-in-undo"
        data-armed={armed}
        aria-label={armed ? `Undo check-in for ${name}? Tap again to confirm` : `${name} is attended. Tap to undo`}
        aria-describedby={armed ? hintId : undefined}
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : armed ? (
          <Undo2 className="h-4 w-4" />
        ) : (
          <Check className="h-4 w-4" />
        )}
        {armed ? "Undo?" : "Attended"}
      </Button>
      {armed && (
        <p
          id={hintId}
          role="status"
          className="absolute right-0 top-full z-10 mt-1 w-56 rounded-md border border-border bg-card px-2.5 py-1.5 text-[11px] leading-snug text-muted shadow-soft animate-fade-in"
        >
          {untickConfirmCopy(name).body}
        </p>
      )}
    </div>
  );
}

export interface NoShowTarget {
  bookingId: string;
  name: string;
}

/** "Mark {name} as a no-show?", saying what happens to the credit. */
export function NoShowDialog({
  audience,
  target,
  onClose,
  onMarked,
  onRefused,
}: {
  audience: CheckInAudience;
  /** The dialog is open while this is set. */
  target: NoShowTarget | null;
  onClose: () => void;
  onMarked: (target: NoShowTarget) => void;
  /** Refused: the row behind may be out of date, so the caller re-reads it. */
  onRefused: () => void;
}) {
  const { api } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!target) return null;
  const copy = noShowConfirmCopy(target.name);

  function close() {
    setErr(null);
    onClose();
  }

  async function confirm() {
    if (!api || busy || !target) return;
    setBusy(true);
    setErr(null);
    try {
      await markNoShow(api, audience, target.bookingId);
      onMarked(target);
    } catch (e) {
      setErr(markRefusal(e));
      onRefused();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && close()} title={copy.title}>
      <p className="text-sm text-ink">{copy.body}</p>
      {err && (
        <p role="alert" className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
          {err}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close} disabled={busy}>
          {copy.keep}
        </Button>
        <Button type="button" variant="danger" onClick={() => void confirm()} disabled={busy} data-testid="no-show-confirm">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {copy.confirm}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
