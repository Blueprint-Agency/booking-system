"use client";
// A booking's Status: the dropdown that changes it, and the question asked
// before a change that moves a credit, gives a place up or takes one again, or
// calls a member absent.

import { Loader2 } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Button, Dialog, DialogFooter, SelectMenu } from "@/components/ui";
import {
  choicesOf,
  confirmCopy,
  confirmInRed,
  STATUS_LABEL,
  STATUS_TONE,
  statusMenuOptions,
  type AttendanceRow,
  type StatusChoice,
  type Unit,
} from "@/lib/attendance-table";
import type { StaffRole } from "@/lib/class-seats";
import { cn } from "@/lib/utils";

/**
 * The status, and under it the same one ticked among what it may be changed to.
 * The word is coloured and has no icon. A booking with nothing to change it to, as on a
 * cancelled class, is the word alone.
 */
export function StatusMenu({
  row,
  unit,
  busy,
  locked,
  onChoose,
}: {
  row: AttendanceRow;
  unit: Unit;
  /** This row's change is being saved. */
  busy: boolean;
  /** Some row's is. */
  locked: boolean;
  onChoose: (choice: StatusChoice) => void;
}) {
  const timezone = useStudioZone();
  const label = STATUS_LABEL[row.status];
  const options = statusMenuOptions(row, unit, timezone);
  const tone = STATUS_TONE[row.status];
  // The menu's own height and sides, so the two words line up down a list.
  if (options.length === 0) return <span className={cn("flex min-h-11 w-fit items-center px-2 font-semibold md:min-h-10", tone)}>{label}</span>;
  return (
    <SelectMenu
      // What it says now comes first, so it can be asked for by the word on it.
      ariaLabel={`${label}, status for ${row.name}`}
      value={row.status}
      options={options}
      disabled={locked}
      search={false}
      typeToPick={false}
      onChange={(to) => {
        const choice = choicesOf(row).find((c) => c.to === to);
        if (choice) onChoose(choice);
      }}
      triggerContent={
        <span className={cn("flex items-center gap-1.5 whitespace-nowrap font-semibold", tone)}>
          {label}
          {busy && <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin text-muted" />}
        </span>
      }
      // The word and its arrow, with no box until it is pointed at or open.
      className="w-fit"
      triggerClassName="gap-1 border-0 bg-transparent px-2 py-1 hover:bg-paper aria-expanded:bg-paper"
    />
  );
}

export interface PendingChange {
  row: AttendanceRow;
  choice: StatusChoice;
  /** The class or session had started when it was chosen. */
  started: boolean;
}

/** "Mark {name} as a no-show?", and what happens to the credit and the place. */
export function StatusDialog({
  pending,
  role,
  unit,
  busy,
  error,
  onConfirm,
  onShow,
  onClose,
}: {
  /** The dialog is open while this is set. */
  pending: PendingChange | null;
  role: StaffRole;
  unit: Unit;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  /** Show the member's other booking on the class, by its code. */
  onShow: (code: string) => void;
  onClose: () => void;
}) {
  if (!pending) return null;
  const { row, choice, started } = pending;
  const copy = confirmCopy(row, choice, unit, { role, started });
  const other = choice.other_booking;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={copy.title} busy={busy}>
      <p className="text-sm text-ink">{copy.body}</p>
      {error && (
        <p role="alert" className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          {copy.keep}
        </Button>
        {other && !choice.member_blocked && (
          <Button type="button" variant="primary" onClick={() => onShow(other.code)}>
            Show that booking
          </Button>
        )}
        {copy.confirm && (
          <Button
            type="button"
            variant={confirmInRed(row.status, choice.to, started) ? "danger" : "primary"}
            onClick={onConfirm}
            disabled={busy}
            data-testid="status-confirm"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {copy.confirm}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
