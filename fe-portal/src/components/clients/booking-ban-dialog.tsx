"use client";
import { useState } from "react";
import { Button, Dialog, DialogFooter, Input, Label } from "@/components/ui";
import { useBusy } from "@/lib/use-busy";

const DEFAULT_DAYS = 7;
/** The longest ban the API takes (`BOOKING_BAN_MAX_DAYS`, be/src/services/clients/booking-ban.ts). */
const MAX_DAYS = 365;

/** Stop a member booking for themselves for a number of days (a Booking ban). */
export function BookingBanDialog({
  name,
  onSave,
  onClose,
}: {
  name: string;
  onSave: (ban: { days: number; reason?: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [days, setDays] = useState(String(DEFAULT_DAYS));
  const [reason, setReason] = useState("");
  const [busy, run] = useBusy();
  const count = Number(days);
  const valid = Number.isInteger(count) && count >= 1 && count <= MAX_DAYS;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Ban ${name} from booking?`}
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
          <p className="text-xs text-muted">Starts now and ends by itself.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ban-reason">Reason (only staff see this)</Label>
          <textarea
            id="ban-reason"
            rows={3}
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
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
