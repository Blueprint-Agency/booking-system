"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Label } from "@/components/ui";
import { useBusy } from "@/lib/use-busy";

/**
 * Take back a **Complimentary Package** given by mistake.
 *
 * Deliberately not the Refund dialog: no money moved, so there is nothing to
 * give back — the package row goes, and the classes it paid for that have not
 * been held are cancelled. The backend refuses this once a class it paid for
 * has been held, so the dialog says what will happen and lets the server be the
 * one that says no.
 */
export function RemovePackageDialog({
  packageName,
  onConfirm,
  onClose,
}: {
  packageName: string;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Remove ${packageName}?`}
      busy={busy}
      description="Deletes the package and cancels their upcoming bookings on it."
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!reason.trim()) return;
          void run(() => onConfirm(reason.trim()));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="remove-reason">Reason (required)</Label>
          <textarea
            id="remove-reason"
            rows={3}
            maxLength={2000}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || !reason.trim()}
            className="bg-error text-white hover:bg-error/90"
          >
            Remove package
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
