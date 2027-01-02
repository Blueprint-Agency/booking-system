"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label } from "@/components/ui";
import { MAX_PACKAGE_BALANCE, typedBalance } from "@/lib/package-balance";
import { useBusy } from "@/lib/use-busy";
import type { ClientPackage } from "@/types";

export function PackageSetBalanceDialog({
  pkg,
  onSave,
  onClose,
}: {
  pkg: ClientPackage;
  onSave: (newBalance: number, reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [balance, setBalance] = useState<string>(
    String(pkg.creditsOrSessionsRemaining ?? 0)
  );
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  const current = pkg.creditsOrSessionsRemaining ?? 0;
  const newVal = typedBalance(balance);
  const delta = newVal === null ? null : newVal - current;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Set credit balance — ${pkg.packageName}`}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (newVal === null || delta === 0 || !reason.trim()) return;
          void run(() => onSave(newVal, reason.trim()));
        }}
      >
        <div className="text-sm text-muted">
          Current balance: <span className="font-semibold text-ink">{current}</span>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bal">New balance</Label>
          <Input
            id="bal"
            type="number"
            min={0}
            max={MAX_PACKAGE_BALANCE}
            value={balance}
            onChange={(e) => setBalance(e.target.value)}
          />
          <div className="text-xs text-muted">
            Change: {delta === null ? "–" : delta >= 0 ? `+${delta}` : delta}
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bal-reason">Reason (required)</Label>
          <textarea
            id="bal-reason"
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
          <Button type="submit" disabled={busy || newVal === null || delta === 0 || !reason.trim()}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
