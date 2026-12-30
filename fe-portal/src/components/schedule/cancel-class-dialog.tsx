"use client";
// Cancelling a whole class, by an Admin from the class's page or by the
// Instructor who leads it (Schedule classes) from their schedule or its page.
// Both are told how many members are booked and what happens to their credits;
// an Instructor's cancel also wants a reason, which every admin is sent.

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button, Dialog, DialogFooter, Label, Textarea } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import type { StaffRole } from "@/lib/class-seats";
import { formatDate, formatTime } from "@/lib/formatters";
import {
  cancelClass,
  checkedInCancelLines,
  checkedInRefusal,
  classCancelErrorMessage,
  classCancelLines,
} from "@/lib/schedule";

export interface CancellableClass {
  id: string;
  label: string;
  startsAt: string;
  /** Members whose bookings the cancel ends. */
  bookedCount: number;
  /** Members in its line, where the caller knows. */
  waitingCount?: number;
}

export function CancelClassDialog({
  role,
  target,
  onClose,
  onCancelled,
}: {
  role: StaffRole;
  /** The class being cancelled; null keeps the dialog shut. */
  target: CancellableClass | null;
  onClose: () => void;
  onCancelled: () => void | Promise<void>;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the backend refuses because people are checked in: the next press
  // is staff cancelling anyway, having been told how many.
  const [checkedIn, setCheckedIn] = useState<number | null>(null);
  const needsReason = role === "instructor";

  function close() {
    setReason("");
    setCheckedIn(null);
    setError(null);
    onClose();
  }

  async function submit() {
    if (!api || !target) return;
    setBusy(true);
    setError(null);
    try {
      await cancelClass(api, target.id, { role, reason: reason.trim(), checkedIn });
      toast.success(`${target.label} cancelled`);
      setReason("");
      setCheckedIn(null);
      await onCancelled();
    } catch (err) {
      const refused = checkedInRefusal(err);
      if (refused) setCheckedIn(refused);
      else setError(classCancelErrorMessage(err, timezone));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(o) => !o && close()}
      title="Cancel class"
      busy={busy}
      description={
        target
          ? `${target.label} · ${formatDate(timezone, target.startsAt, "EEE d MMM")} ${formatTime(timezone, target.startsAt)}`
          : undefined
      }
    >
      {target && (
        <div className="space-y-2 text-sm text-ink">
          {classCancelLines(role, target.bookedCount, target.waitingCount ?? 0).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      {needsReason && (
        <div className="mt-4 space-y-1.5">
          <Label htmlFor="cancel-reason">Reason (required)</Label>
          <Textarea
            id="cancel-reason"
            value={reason}
            maxLength={500}
            onChange={(ev) => setReason(ev.target.value)}
            placeholder="Why are you cancelling this class?"
          />
        </div>
      )}
      {checkedIn !== null && (
        <div role="alert" className="mt-4 space-y-1 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm text-ink">
          {checkedInCancelLines(role, checkedIn).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      {error && (
        <div role="alert" className="mt-3 rounded-lg border border-error/30 bg-error/5 p-3 text-xs text-error">
          {error}
        </div>
      )}
      <DialogFooter>
        <Button variant="secondary" onClick={close} disabled={busy}>
          Keep class
        </Button>
        <Button
          variant="danger"
          onClick={() => void submit()}
          disabled={busy || (needsReason && reason.trim().length === 0)}
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {checkedIn === null ? "Cancel class" : "Cancel anyway"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
