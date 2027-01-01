"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label, RadioGroup } from "@/components/ui";
import {
  ADD_ON_METHODS,
  addOnPayload,
  isCorrection,
  isNewSale,
  type AddOnMethod,
  type AddOnPayload,
} from "@/lib/cross-location";
import { ProcessedByField } from "@/components/sales/processed-by";
import { useBusy } from "@/lib/use-busy";

/**
 * Staff attach, correct or remove a **Cross-Location Add-On** on one Unlimited
 * Plan (§5). One attached at a price is a sale the studio has already taken the
 * money for, so staff say how it was paid and who processed it; correcting its
 * amount afterwards does not ask again. Every change is logged with its reason.
 */
export function CrossLocationDialog({
  packageName,
  memberName,
  currentPaidSgd,
  onSave,
  onClose,
}: {
  packageName: string;
  memberName: string;
  /** What the plan carries today — null means Home Location only. */
  currentPaidSgd: string | null;
  onSave: (payload: AddOnPayload) => Promise<void>;
  onClose: () => void;
}) {
  const attached = currentPaidSgd !== null;
  const [amount, setAmount] = useState(currentPaidSgd ?? "");
  const [method, setMethod] = useState<AddOnMethod | null>(null);
  const [processedBy, setProcessedBy] = useState("");
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  const form = { currentPaidSgd, amount, method, processedBy, reason };
  const payload = addOnPayload(form);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Cross-Location Add-On — ${packageName}`}
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (payload) void run(() => onSave(payload));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="xloc-amount">Amount paid (SGD)</Label>
          <Input
            id="xloc-amount"
            type="number"
            min="0"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          {isCorrection(currentPaidSgd) && (
            <p className="text-xs text-muted">
              Changing the amount corrects this sale. To record another payment, remove the Add-On first, then add it again.
            </p>
          )}
        </div>
        {isNewSale(form) && (
          <>
            <div className="space-y-1.5">
              <Label>Payment method (required)</Label>
              <RadioGroup
                label="Payment method"
                value={method}
                onValueChange={setMethod}
                options={ADD_ON_METHODS}
                className="grid grid-cols-3 gap-2 space-y-0"
              />
            </div>
            <ProcessedByField id="xloc-processed-by" customerName={memberName} value={processedBy} onChange={setProcessedBy} />
          </>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="xloc-reason">Reason (required)</Label>
          <textarea
            id="xloc-reason"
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
          {attached && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy || !reason.trim()}
              onClick={() => void run(() => onSave({ paid_sgd: null, reason: reason.trim() }))}
            >
              Remove Add-On
            </Button>
          )}
          <Button type="submit" disabled={busy || !payload}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
