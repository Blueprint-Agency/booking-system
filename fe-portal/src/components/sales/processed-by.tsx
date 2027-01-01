"use client";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button, Dialog, DialogFooter, Label, LoadFailure, SelectMenu } from "@/components/ui";
import {
  chosenNow,
  fetchProcessors,
  processedByFailure,
  processorOptions,
  saveProcessedBy,
  type ProcessedBy,
  type Processor,
} from "@/lib/processed-by";
import { useBusy } from "@/lib/use-busy";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Who conducted a sale (`processed_by` to the API): the field a sale is added with, and the line that shows
 * it on one already made, with the dialog that changes it. Finance and the
 * customer's page use the same line, so both change it the same way.
 */

export const useProcessors = () => useRead<Processor[]>("sale-processors", fetchProcessors, { scope: "sale-processors" });

export function ProcessedByField({
  id,
  customerName,
  value,
  onChange,
  past,
}: {
  id: string;
  customerName: string;
  value: string;
  onChange: (chosen: string) => void;
  /** For a sale already made: whoever conducted it may have left since. */
  past?: boolean;
}) {
  const { read, retry } = useProcessors();
  const options = useMemo(
    () => processorOptions(customerName, read.status === "loaded" ? read.data : [], { past }),
    [customerName, read, past],
  );
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Conducted by</Label>
      <SelectMenu
        id={id}
        required
        requiredMessage="Choose who conducted this sale."
        disabled={read.status === "loading"}
        value={value}
        onChange={onChange}
        placeholder={read.status === "loading" ? "Loading…" : "Choose"}
        options={options}
      />
      {/* The customer can still be chosen without it. */}
      {read.status === "failed" && <LoadFailure what="your staff" variant="inline" onRetry={retry} />}
    </div>
  );
}

/** The name, and Change beside it where staff may. */
export function ProcessedByValue({
  value,
  what,
  customerName,
  onChanged,
  className,
}: {
  value: ProcessedBy;
  /** What was sold, for the button's name and the dialog's: "Bundle of 10". */
  what: string;
  customerName: string;
  /** Left out for somebody who may only read it. */
  onChanged?: (now: ProcessedBy) => void;
  className?: string;
}) {
  const [changing, setChanging] = useState(false);
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-baseline gap-x-2", className)}>
      <span className={cn("min-w-0 break-words", value.by === "not_set" && "text-muted")}>{value.name}</span>
      {onChanged && (
        <button
          type="button"
          data-compact
          aria-haspopup="dialog"
          aria-label={`${value.by === "not_set" ? "Set" : "Change"} who conducted ${what}`}
          onClick={() => setChanging(true)}
          className="tap-area rounded font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {value.by === "not_set" ? "Set" : "Change"}
        </button>
      )}
      {changing && onChanged && (
        <ProcessedByDialog
          value={value}
          what={what}
          customerName={customerName}
          onClose={() => setChanging(false)}
          onSaved={(now) => {
            setChanging(false);
            onChanged(now);
          }}
        />
      )}
    </span>
  );
}

function ProcessedByDialog({
  value,
  what,
  customerName,
  onClose,
  onSaved,
}: {
  value: ProcessedBy;
  what: string;
  customerName: string;
  onClose: () => void;
  onSaved: (now: ProcessedBy) => void;
}) {
  const { api } = useWorkspace();
  const now = chosenNow(value);
  const [chosen, setChosen] = useState(now);
  const [busy, run] = useBusy();

  async function save() {
    if (!api) return;
    try {
      const saved = await saveProcessedBy(api, value, chosen, customerName);
      toast.success(`Saved. Conducted by ${saved.name}.`);
      onSaved(saved);
    } catch (err) {
      toast.error(processedByFailure(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title="Who conducted this sale?" description={what} busy={busy}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (chosen && chosen !== now) void run(save);
        }}
      >
        <ProcessedByField id="processed-by" customerName={customerName} value={chosen} onChange={setChosen} past />
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !chosen || chosen === now}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
