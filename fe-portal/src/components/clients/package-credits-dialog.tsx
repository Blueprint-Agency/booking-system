"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label, RadioGroup, Textarea } from "@/components/ui";
import type { ApiPackage } from "@/lib/customer-profile";
import {
  balanceChange,
  balanceModes,
  balanceProblem,
  MAX_PACKAGE_BALANCE,
  type BalanceChange,
  type BalanceMode,
} from "@/lib/package-balance";
import { useBusy } from "@/lib/use-busy";
import { cn } from "@/lib/utils";

const MODE_LABEL: Record<BalanceMode, string> = { add: "Add or take away", set: "Set the number left" };

/** Change what is left on a package: by so many, or to a number. Logged with its reason either way. */
export function PackageCreditsDialog({
  pkg,
  onSave,
  onClose,
}: {
  pkg: ApiPackage;
  onSave: (change: BalanceChange, reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const noun = pkg.kind === "pt" ? "sessions" : "credits";
  const modes = balanceModes(pkg.kind);
  const current = pkg.credits_or_sessions_remaining ?? 0;
  const [mode, setMode] = useState<BalanceMode>("add");
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  const change = balanceChange(mode, typed, current);
  const problem = balanceProblem(mode, typed, current, noun);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Change ${noun}`} description={pkg.package_name} busy={busy}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (change && reason.trim()) void run(() => onSave(change, reason.trim()));
        }}
      >
        {modes.length > 1 && (
          <RadioGroup
            label="How to change it"
            value={mode}
            onValueChange={(m) => {
              setMode(m);
              setTyped("");
            }}
            options={modes.map((m) => ({ value: m, label: MODE_LABEL[m] }))}
            className="grid gap-2 space-y-0 min-[360px]:grid-cols-2"
          />
        )}
        <div className="space-y-1.5">
          <Label htmlFor="credits-number">{mode === "add" ? `How many ${noun}` : `${noun[0].toUpperCase()}${noun.slice(1)} left`}</Label>
          <Input
            id="credits-number"
            type="number"
            required
            min={mode === "add" ? -MAX_PACKAGE_BALANCE : 0}
            max={MAX_PACKAGE_BALANCE}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={mode === "add" ? "1, or -1 to take one away" : undefined}
            aria-describedby="credits-after"
          />
          <p id="credits-after" role="status" className={cn("text-xs", problem ? "text-error" : "text-muted")}>
            {problem ?? `${current} left now${change ? `, ${change.after} after` : ""}.`}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="credits-reason">Reason (required)</Label>
          <Textarea
            id="credits-reason"
            rows={3}
            maxLength={2000}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !change || !reason.trim()}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
