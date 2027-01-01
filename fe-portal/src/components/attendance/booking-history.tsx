"use client";
// A booking's history: every change of its Status, newest first, with the
// booking code, its seat and whether it came off the waitlist, which the
// attendance table's rows no longer carry.

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Dialog, LoadFailure } from "@/components/ui";
import {
  fetchBookingHistory,
  historyLine,
  historyTitle,
  type AttendanceRow,
  type BookingHistory,
} from "@/lib/attendance-table";
import { seatTag, type StaffRole } from "@/lib/class-seats";
import { useWorkspace } from "@/lib/workspace-context";

export function BookingHistoryDialog({
  role,
  row,
  onClose,
}: {
  role: StaffRole;
  /** The dialog is open while this is set. */
  row: AttendanceRow | null;
  onClose: () => void;
}) {
  if (!row) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={row.name} description="Booking history" dirty={false} className="max-w-md">
      {/* Keyed, so another booking's history never shows while this one's is read. */}
      <History key={row.booking_id} role={role} row={row} />
    </Dialog>
  );
}

function History({ role, row }: { role: StaffRole; row: AttendanceRow }) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [history, setHistory] = useState<BookingHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!api) return;
    let live = true;
    fetchBookingHistory(api, role, row.booking_id).then(
      (h) => live && setHistory(h),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [api, role, row.booking_id, attempt]);

  const facts: [string, string][] = [["Booking code", row.code]];
  if (history?.seat) facts.push(["Seat", seatTag(history.seat) ?? "Online"]);
  if (history?.promoted_from_waitlist) facts.push(["Waitlist", "Promoted from waitlist"]);

  return (
    <div data-testid="booking-history">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-b border-border pb-4 text-sm">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-muted">{name}</dt>
            <dd className="break-words font-medium text-ink">{value}</dd>
          </div>
        ))}
      </dl>
      {failed ? (
        <LoadFailure
          variant="inline"
          what="the history"
          onRetry={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
          className="mt-4"
        />
      ) : !history ? (
        <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Loading history…
        </p>
      ) : (
        <ol className="divide-y divide-border">
          {history.changes.map((c, i) => (
            <li key={i} className="py-2.5">
              <div className="text-[14px] font-semibold text-ink">{historyTitle(c)}</div>
              <div className="text-sm text-muted">{historyLine(timezone, c)}</div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
