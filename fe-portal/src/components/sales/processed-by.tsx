"use client";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button, Dialog, DialogFooter, FactAction, Label, LoadFailure, SelectMenu, type FactRow } from "@/components/ui";
import { NewTabLink } from "@/components/ui/new-tab-link";
import {
  chosenNow,
  fetchProcessors,
  processedByFailure,
  processorOptions,
  saveProcessedBy,
  sellerName,
  type ProcessedBy,
  type Processor,
} from "@/lib/processed-by";
import { useBusy } from "@/lib/use-busy";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Who sold a sale (`processed_by` to the API): the field a sale is added with, and the line that shows
 * it on one already made, with the dialog that changes it. Finance and the
 * customer's page use the same line, so both change it the same way.
 */

export const useProcessors = () => useRead<Processor[]>("sale-processors", fetchProcessors, { scope: "sale-processors" });

export function ProcessedByField({
  id,
  value,
  onChange,
  past,
}: {
  id: string;
  value: string;
  onChange: (chosen: string) => void;
  /** For a sale already made: whoever sold it may have left since. */
  past?: boolean;
}) {
  const { read, retry } = useProcessors();
  const options = useMemo(
    () => processorOptions(read.status === "loaded" ? read.data : [], { past }),
    [read, past],
  );
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Sold by</Label>
      <SelectMenu
        id={id}
        required
        requiredMessage="Choose who sold this."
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
  onChanged,
  href,
  className,
}: {
  value: ProcessedBy;
  /** What was sold, for the button's name and the dialog's: "Bundle of 10". */
  what: string;
  /** Left out for somebody who may only read it. */
  onChanged?: (now: ProcessedBy) => void;
  /** Their page, opened in a new tab. Left out, the name is plain. */
  href?: string | null;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-baseline gap-x-2", className)}>
      <span className={cn("min-w-0 break-words", value.by === "not_set" && "text-muted")}>
        {href ? <NewTabLink href={href}>{sellerName(value)}</NewTabLink> : sellerName(value)}
      </span>
      {onChanged && <ProcessedByChange value={value} what={what} onChanged={onChanged} />}
    </span>
  );
}

/** Change, or Set while nobody is recorded, and the dialog it opens. */
function ProcessedByChange({ value, what, onChanged }: { value: ProcessedBy; what: string; onChanged: (now: ProcessedBy) => void }) {
  const [changing, setChanging] = useState(false);
  return (
    <>
      <FactAction
        aria-haspopup="dialog"
        aria-label={`${value.by === "not_set" ? "Set" : "Change"} who sold ${what}`}
        onClick={() => setChanging(true)}
      >
        {value.by === "not_set" ? "Set" : "Change"}
      </FactAction>
      {changing && (
        <ProcessedByDialog
          value={value}
          what={what}
          onClose={() => setChanging(false)}
          onSaved={(now) => {
            setChanging(false);
            onChanged(now);
          }}
        />
      )}
    </>
  );
}

/** Who sold it, as a row of `FactRows`; none where the sale says nothing of it. */
export function soldByRow(
  value: ProcessedBy | null | undefined,
  what: string,
  onChanged?: (now: ProcessedBy) => void,
): FactRow | null {
  if (!value) return null;
  return {
    label: "Sold by",
    value: value.by === "not_set" ? <span className="text-muted">{sellerName(value)}</span> : sellerName(value),
    action: onChanged && <ProcessedByChange value={value} what={what} onChanged={onChanged} />,
  };
}

function ProcessedByDialog({
  value,
  what,
  onClose,
  onSaved,
}: {
  value: ProcessedBy;
  what: string;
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
      const saved = await saveProcessedBy(api, value, chosen);
      toast.success(saved.by === "customer" ? "Saved as a self-purchase." : `Saved. Sold by ${saved.name}.`);
      onSaved(saved);
    } catch (err) {
      toast.error(processedByFailure(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title="Who sold this?" description={what} busy={busy}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (chosen && chosen !== now) void run(save);
        }}
      >
        <ProcessedByField id="processed-by" value={chosen} onChange={setChosen} past />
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
