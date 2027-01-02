"use client";
// A class's seats on its page's Details, in both portals (spec-waitlist.md §10).

import { seatsSummary, type ClassSeats } from "@/lib/class-seats";
import { waitlistStat, type ClassWaitlist } from "@/lib/class-waitlist";

export function Stat({
  label,
  value,
  sub,
  tone = "ink",
  name,
}: {
  label: string;
  value: string;
  sub?: string;
  /** The value is a name, as long as somebody made it: it wraps, where a figure stays whole but on a phone with its text enlarged. */
  name?: boolean;
  /** `warning` when the number is past what the room holds. */
  tone?: "ink" | "warning";
}) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-card p-4">
      <div className="text-xs text-muted">{label}</div>
      <div
        className={`mt-1 text-title font-semibold ${name ? "break-words" : "tabular-nums md:whitespace-nowrap"} ${
          tone === "warning" ? "text-warning-ink" : "text-ink"
        }`}
      >
        {value}
      </div>
      {sub && <div className="break-words text-xs text-muted">{sub}</div>}
    </div>
  );
}

/** One kind of seat: its label, used / capacity, and a bar that fills with it. */
function SeatLine({ label, used, capacity }: { label: string; used: number; capacity: number }) {
  const over = used > capacity;
  const pct = capacity > 0 ? Math.min(100, Math.round((used / capacity) * 100)) : used > 0 ? 100 : 0;
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm">
        <span className="text-muted">{label}</span>
        <span className={`font-semibold tabular-nums ${over ? "text-warning-ink" : "text-ink"}`}>
          {used} / {capacity}
        </span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-warm" aria-hidden>
        <div
          className={`h-full rounded-full ${over ? "bg-warning" : "bg-accent"}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/**
 * "Booked 8 / 16", the seats by kind (online and buffer, each on its own
 * line so neither wraps mid-number), and the waitlist.
 */
export function SeatStats({ seats }: { seats: ClassSeats & Pick<ClassWaitlist, "waiting" | "capacity_waitlist"> }) {
  const s = seatsSummary(seats);
  const noLine = seats.capacity_waitlist === 0 && seats.waiting === 0;
  return (
    <>
      <Stat
        label="Booked"
        value={s.booked}
        sub="of attendance capacity"
        tone={seats.attending > seats.attendance_capacity ? "warning" : "ink"}
      />
      <div className="min-w-0 rounded-xl border border-border bg-card p-4">
        <div className="mb-2 text-xs text-muted">Seats</div>
        <div className="space-y-2">
          <SeatLine label="Online" used={seats.online_used} capacity={seats.capacity_online} />
          <SeatLine label="Buffer" used={seats.buffer_used} capacity={seats.capacity_buffer} />
        </div>
        {s.overbooked && <div className="mt-2 text-xs font-medium text-warning-ink">{s.overbooked}</div>}
      </div>
      <Stat
        label="Waitlist"
        value={noLine ? "None" : waitlistStat(seats)}
        sub={noLine ? "no waitlist on this class" : "waiting / places"}
      />
    </>
  );
}
