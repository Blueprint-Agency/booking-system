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
import { cancelClass, classCancelErrorMessage, classCancelLines } from "@/lib/schedule";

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
  const needsReason = role === "instructor";

  function close() {
    setReason("");
    setError(null);
    onClose();
  }

  async function submit() {
    if (!api || !target) return;
    setBusy(true);
    setError(null);
    try {
      if (needsReason) {
        await api.post(`/portal/instructor/schedule/classes/${target.id}/cancel`, { reason: reason.trim() });
      } else {
        await cancelClass(api, target.id);
      }
      toast.success(`${target.label} cancelled`);
      setReason("");
      await onCancelled();
    } catch (err) {
      setError(classCancelErrorMessage(err, timezone));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(o) => {
        if (!o && !busy) close();
      }}
      title="Cancel class"
      dirty={busy ? false : undefined}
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
          Cancel class
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
