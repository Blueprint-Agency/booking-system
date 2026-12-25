"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDate } from "@/lib/formatters";
import { useBusy } from "@/lib/use-busy";

const DEFAULT_DAYS = 7;
/** The longest ban the API takes (`BOOKING_BAN_MAX_DAYS`, be/src/services/clients/booking-ban.ts). */
const MAX_DAYS = 365;

/** When a ban ends, with the year: one can last that long. */
export const banEnd = (timezone: string, until: string) =>
  `${formatDate(timezone, until, "EEE d MMM yyyy")}, ${formatDate(timezone, until, "h:mma").toLowerCase()}`;

/** Stop a member booking for themselves for a number of days (a Booking ban), or change the ban they have. */
export function BookingBanDialog({
  name,
  current,
  onSave,
  onClose,
}: {
  name: string;
  /** The ban already running, which saving replaces. */
  current: { until: string; reason: string | null } | null;
  onSave: (ban: { days: number; reason?: string }) => Promise<void>;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  // A running ban has no length to put back, only an end: the new one is typed.
  const [days, setDays] = useState(current ? "" : String(DEFAULT_DAYS));
  const [reason, setReason] = useState(current?.reason ?? "");
  const [busy, run] = useBusy();
  const count = Number(days);
  const valid = Number.isInteger(count) && count >= 1 && count <= MAX_DAYS;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={current ? `Change ${name}'s booking ban` : `Ban ${name} from booking?`}
      description="They can still sign in, and see and cancel what they've booked. They can't book classes, workshops or private sessions, or join a waitlist, until the ban ends. Staff can still book them in."
      busy={busy}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          void run(() => onSave({ days: count, reason: reason.trim() || undefined }));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="ban-days">Number of days</Label>
          <Input
            id="ban-days"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_DAYS}
            step={1}
            required
            value={days}
            onChange={(e) => setDays(e.target.value)}
          />
          <p className="text-xs text-muted">
            {current
              ? `Counted from now. It replaces the ban that ends ${banEnd(timezone, current.until)}.`
              : "Starts now and ends by itself."}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ban-reason">Reason (optional)</Label>
          <textarea
            id="ban-reason"
            rows={3}
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
          <p className="text-xs text-muted">
            The member app never shows it. It is in the file &ldquo;Download data&rdquo; makes, if they ask for theirs.
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !valid}>
            {valid ? `Ban for ${count} ${count === 1 ? "day" : "days"}` : "Ban from booking"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
