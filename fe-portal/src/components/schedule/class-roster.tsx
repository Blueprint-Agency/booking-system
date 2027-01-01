"use client";
// The class page's seats and its attendance table, shared by the admin and
// instructor portals (spec-waitlist.md §10). The table is the Attendance page's
// own (components/attendance); everything that differs between the two roles is
// the `role` prop and what the server sends each.

import { useState } from "react";
import { AttendanceTable } from "@/components/attendance/attendance-table";
import { DeskLink } from "@/components/check-in/desk-link";
import type { AttendanceTable as AttendanceTableData } from "@/lib/attendance-table";
import { seatsSummary, type ClassSeats, type StaffRole } from "@/lib/class-seats";
import { waitlistStat, type ClassWaitlist } from "@/lib/class-waitlist";

export function Stat({
  label,
  value,
  sub,
  tone = "ink",
}: {
  label: string;
  value: string;
  sub?: string;
  /** `warning` when the number is past what the room holds. */
  tone?: "ink" | "warning";
}) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-card p-4 shadow-soft">
      <div className="text-xs font-medium uppercase tracking-wide text-muted">{label}</div>
      <div
        className={`mt-1 whitespace-nowrap text-lg font-semibold tabular-nums ${
          tone === "warning" ? "text-warning-ink" : "text-ink"
        }`}
      >
        {value}
      </div>
      {sub && <div className="truncate text-xs text-muted">{sub}</div>}
    </div>
  );
}

/** One kind of seat: its label, used / capacity, and a bar that fills with it. */
function SeatLine({ label, used, capacity }: { label: string; used: number; capacity: number }) {
  const over = used > capacity;
  const pct = capacity > 0 ? Math.min(100, Math.round((used / capacity) * 100)) : used > 0 ? 100 : 0;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-sm">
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
      <div className="min-w-0 rounded-xl border border-border bg-card p-4 shadow-soft">
        <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">Seats</div>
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

export function ClassRoster({
  role,
  data,
  canAdd,
  onChanged,
}: {
  role: StaffRole;
  data: {
    id: string;
    lifecycle: "active" | "cancelled";
    starts_at: string;
    class_type: { name: string } | null;
    instructor: { name: string } | null;
    location: { id: string; name: string } | null;
    room: { name: string } | null;
    attendance_opens_at: string;
    attendance: AttendanceTableData;
  };
  /** Whether Add member is offered (`offersAddMember`): on any class but a cancelled one, started or not. */
  canAdd: boolean;
  /**
   * A booking was added or changed, or a change to one was refused as out of
   * date: re-read the class in place, so the seats and the table agree.
   */
  onChanged: () => void;
}) {
  // A change answers with the table as it now is: shown until the class itself
  // has been read again, so the row moves at once.
  const [answered, setAnswered] = useState<{ over: AttendanceTableData; table: AttendanceTableData } | null>(null);
  const table = answered?.over === data.attendance ? answered.table : data.attendance;
  const cancelled = data.lifecycle === "cancelled";
  return (
    <div className="mt-6">
      <AttendanceTable
        role={role}
        session={{
          kind: "class",
          id: data.id,
          name: data.class_type?.name ?? "Class",
          starts_at: data.starts_at,
          attendance_opens_at: data.attendance_opens_at,
          instructor: data.instructor?.name ?? null,
          place: [data.room?.name, data.location?.name].filter(Boolean).join(", ") || null,
          cancelled,
        }}
        table={table}
        canAdd={canAdd}
        link={
          !cancelled &&
          table.rows.length > 0 && (
            <DeskLink
              role={role}
              session={`class:${data.id}`}
              startsAt={data.starts_at}
              locationId={data.location?.id ?? null}
            />
          )
        }
        onChanged={(t) => {
          setAnswered({ over: data.attendance, table: t });
          onChanged();
        }}
        onRefused={onChanged}
        onAdded={onChanged}
      />
    </div>
  );
}
