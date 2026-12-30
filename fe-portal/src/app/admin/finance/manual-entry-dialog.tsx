"use client";

import { useId, useState } from "react";
import { toast } from "sonner";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Button, Dialog, DialogFooter, Input, Label, LoadFailure, Select } from "@/components/ui";
import { fetchPayableInstructors } from "@/lib/catalog";
import { createManualEntry, financeErrorMessage } from "@/lib/finance";
import { EARLIEST_DATE, LATEST_DATE } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { parseAmount } from "@/lib/pay-box";
import { useRead } from "@/lib/use-read";
import { useWorkspace } from "@/lib/workspace-context";

/** Money owed an instructor that no session covers, or taken back from them. */
export function ManualEntryDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (entry: { instructorId: string; day: string }) => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const { read: instructors, retry } = useRead("finance-payable-instructors", fetchPayableInstructors, { scope: "finance-lists" });
  const [instructorId, setInstructorId] = useState("");
  const [direction, setDirection] = useState<"pay" | "deduct">("pay");
  const [amount, setAmount] = useState("");
  const [amountLeft, setAmountLeft] = useState(false);
  const [label, setLabel] = useState("");
  const [date, setDate] = useState(() => localDay(timezone));
  const [saving, setSaving] = useState(false);
  const problemId = useId();

  const parsed = parseAmount(amount);
  const sgd = parsed.ok ? parsed.amount : null;
  const problem = parsed.ok ? null : parsed.problem;
  const valid = instructorId !== "" && sgd !== null && label.trim() !== "" && date !== "";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!api || !valid || sgd === null) return;
    setSaving(true);
    try {
      await createManualEntry(api, {
        instructorId,
        amountSgd: direction === "deduct" ? 0 - sgd : sgd,
        label: label.trim(),
        day: date,
        timezone,
      });
      onCreated({ instructorId, day: date });
    } catch (err) {
      toast.error(financeErrorMessage(err, "Couldn't add the entry"));
      setSaving(false);
    }
  }

  const people = instructors.status === "loaded" ? instructors.data : [];
  const archived = people.filter((i) => i.archived);
  const options = (of: typeof people) =>
    of.map((i) => (
      <option key={i.id} value={i.id}>
        {i.archived ? `${i.name} (archived)` : i.name}
      </option>
    ));

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Add pay entry"
      description="For money owed that no session covers."
      busy={saving}
    >
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label htmlFor="me-instructor">Instructor</Label>
          <Select id="me-instructor" required value={instructorId} onChange={(e) => setInstructorId(e.target.value)}>
            <option value="">{instructors.status === "loading" ? "Loading…" : "Select instructor…"}</option>
            {options(people.filter((i) => !i.archived))}
            {/* Somebody who has left may still be owed. */}
            {archived.length > 0 && <optgroup label="Archived">{options(archived)}</optgroup>}
          </Select>
          {instructors.status === "failed" && <LoadFailure what="the instructors" variant="inline" onRetry={retry} />}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-direction">Kind</Label>
          <Select
            id="me-direction"
            value={direction}
            onChange={(e) => setDirection(e.target.value === "deduct" ? "deduct" : "pay")}
          >
            <option value="pay">Extra pay</option>
            <option value="deduct">Deduction</option>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-amount">Amount (S$)</Label>
          <Input
            id="me-amount"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            required
            value={amount}
            aria-invalid={amountLeft && problem !== null}
            aria-describedby={problemId}
            onChange={(e) => {
              setAmount(e.target.value);
              setAmountLeft(false);
            }}
            onBlur={() => setAmountLeft(true)}
          />
          <p id={problemId} role="status" className="text-sm text-error">
            {amountLeft && problem}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-label">Reason</Label>
          <Input
            id="me-label"
            required
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={direction === "deduct" ? "e.g. Overpaid in January" : "e.g. Cover for a sick day"}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="me-date">Date</Label>
          <Input
            id="me-date"
            type="date"
            required
            min={EARLIEST_DATE}
            max={LATEST_DATE}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={!valid || saving}>
            {saving ? "Adding…" : "Add entry"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
