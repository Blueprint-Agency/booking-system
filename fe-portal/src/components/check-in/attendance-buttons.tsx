"use client";
// Taking an attendance mark back, and marking a no-show: the same two controls on the
// check-in desk and on the class page's roster.

import { useEffect, useState } from "react";
import { Check, Loader2, Undo2 } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Button, Dialog, DialogFooter } from "@/components/ui";
import { useWorkspace } from "@/lib/workspace-context";
import { markNoShow, markRefusal, noShowConfirmCopy } from "@/lib/attendance";
import type { CheckInAudience, CheckInMethod } from "@/lib/check-in";
import { formatTime } from "@/lib/formatters";
import { untickConfirmCopy } from "@/lib/untick-confirm";
import { cn } from "@/lib/utils";

/**
 * The size every attendance button shares, so a row is the same before a mark
 * and after it. In px: the portal's rem is 14.4px, so `h-11` falls short of 44.
 */
export const MARK_BUTTON = "h-[44px] w-[108px] px-2 font-semibold lg:h-[40px]";

/** How long "Undo?" waits for its second tap before settling back. */
const UNDO_ARMED_MS = 4000;

/**
 * An attended member's button, showing when they were marked. Undoing takes two
 * taps on the same spot: the first turns it into "Undo?", the second sends it.
 * Tapping elsewhere, or waiting, leaves them attended.
 */
export function UndoButton({
  name,
  bookingId,
  checkedInAt,
  method,
  busy,
  locked,
  onUndo,
}: {
  name: string;
  bookingId: string;
  /** Where the read carries it; the button otherwise says just that they are in. */
  checkedInAt?: string | null;
  method?: CheckInMethod | null;
  busy: boolean;
  locked: boolean;
  onUndo: () => void;
}) {
  const timezone = useStudioZone();
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), UNDO_ARMED_MS);
    return () => window.clearTimeout(t);
  }, [armed]);

  const hintId = `undo-hint-${bookingId}`;
  const time = checkedInAt ? formatTime(timezone, checkedInAt) : null;
  const how = method === "qr" ? " by QR" : method === "code" ? " by code" : "";
  return (
    <div className="relative shrink-0">
      <Button
        type="button"
        variant="secondary"
        className={cn(
          MARK_BUTTON,
          "gap-1.5 tabular-nums",
          // "Attended 12:58pm" on one line, where the roster has room for it.
          time && "@[680px]:w-[156px]",
          armed
            ? "border-error/40 bg-error/10 text-error hover:bg-error/15"
            : "border-transparent bg-sage/15 text-sage hover:bg-sage/20",
        )}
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
        data-mark-button
        title={armed ? undefined : how ? `Marked${how}` : "Attended"}
        aria-label={
          armed
            ? `Undo? Tap again to unmark ${name} as attended`
            : time
              ? `${name} was marked attended at ${time}${how}. Tap to undo`
              : `Attended: ${name}. Tap to undo`
        }
        aria-describedby={armed ? hintId : undefined}
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : armed ? (
          <Undo2 className="h-4 w-4" />
        ) : (
          <Check className="h-4 w-4" />
        )}
        {armed ? (
          "Undo?"
        ) : time ? (
          // Word over time on a narrower roster, so the button takes no room
          // from the name beside it.
          <span className="flex flex-col items-start leading-tight @[680px]:flex-row @[680px]:gap-1">
            <span>Attended</span> <span>{time}</span>
          </span>
        ) : (
          "Attended"
        )}
      </Button>
      {armed && (
        <p
          id={hintId}
          role="status"
          className="absolute right-0 top-full z-10 mt-1 w-56 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs leading-snug text-muted shadow-soft animate-fade-in"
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
    <Dialog open onOpenChange={(o) => !o && close()} title={copy.title} busy={busy}>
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
