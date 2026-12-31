"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label } from "@/components/ui";
import { useBusy } from "@/lib/use-busy";

/**
 * An admin changes a member's email — for a member imported with a
 * placeholder address, or one who has since moved.
 *
 * The member signs in at the new address from now on, keeping every package and
 * booking, and their current sessions end, so a device left signed in stops
 * acting as them. The dialog states only the first.
 * Nothing is emailed to either address in this version.
 */
export function ChangeEmailDialog({
  memberName,
  currentEmail,
  onSave,
  onClose,
}: {
  memberName: string;
  currentEmail: string;
  onSave: (email: string) => Promise<void>;
  onClose: () => void;
}) {
  const [email, setEmail] = useState("");
  const [busy, run] = useBusy();
  const typed = email.trim().toLowerCase();
  const ready = typed !== "" && typed !== currentEmail.trim().toLowerCase();

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Change email — ${memberName}`}
      busy={busy}
      description="They’ll sign in with the new address."
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          void run(() => onSave(typed));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="new-email">New email</Label>
          <Input
            id="new-email"
            type="email"
            required
            autoFocus
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={currentEmail}
          />
          <p className="text-xs text-muted">
            Currently {currentEmail}.
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !ready}>
            Change email
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
