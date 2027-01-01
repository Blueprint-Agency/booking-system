"use client";
// The page of a class or a private session, opened from the schedule, on the
// Admin's side and the Instructor's alike: its name, when and whose, then two
// tabs. Details opens first; Attendance is the Attendance page's own list.

import { useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { ClientList } from "@/components/attendance/client-list";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ScanButton, ScanPanel } from "@/components/check-in/scan-panel";
import { DetailFrame, StateBadge, type DetailBack } from "@/components/schedule/event-detail";
import { LoadFailure, PageTitle, tabPanelProps, UnderlineTabs } from "@/components/ui";
import type { AttendanceTable } from "@/lib/attendance-table";
import type { StaffRole } from "@/lib/class-seats";
import type { ClassWaitlist } from "@/lib/class-waitlist";
import { formatShortDay, formatTime } from "@/lib/formatters";
import { localDay } from "@/lib/local-day";
import { useScanPanel } from "@/lib/use-scan-panel";

type Tab = "details" | "attendance";

export function SessionPage({
  role,
  back,
  kind,
  title,
  badge,
  data,
  edited = false,
  stale = false,
  details,
  canAdd = false,
  waitlist,
  canWorkWaitlist,
  onChanged,
  children,
}: {
  role: StaffRole;
  back: DetailBack;
  kind: "class" | "pt";
  title: string;
  /** What the title does not say, such as that staff added it. */
  badge?: ReactNode;
  data: {
    id: string;
    lifecycle: "active" | "cancelled";
    starts_at: string;
    instructor: { name: string } | null;
    attendance: AttendanceTable;
  };
  /** The edit form holds something not saved: its tab says so from the other. */
  edited?: boolean;
  /** Reading it again failed, so what shows may be out of date. */
  stale?: boolean;
  details: ReactNode;
  /** Whether Add is offered on the list. */
  canAdd?: boolean;
  /** A class's waitlist. */
  waitlist?: ClassWaitlist;
  canWorkWaitlist?: boolean;
  /** Something was changed here, or is out of date: read the session again in place. */
  onChanged: () => void | Promise<void>;
  /** The page's dialogs. */
  children?: ReactNode;
}) {
  const timezone = useStudioZone();
  const search = useSearchParams();
  const tab: Tab = search.get("tab") === "attendance" ? "attendance" : "details";
  const scan = useScanPanel();

  // Kept in the address, so a link can name it and a reload keeps it.
  function open(next: Tab) {
    const url = new URL(window.location.href);
    url.searchParams.delete("filter");
    if (next === "details") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  }

  // A change answers with the list as it now is: shown until the session itself
  // has been read again, so the row moves at once.
  const [answered, setAnswered] = useState<{ over: AttendanceTable; table: AttendanceTable } | null>(null);
  const table = answered?.over === data.attendance ? answered.table : data.attendance;

  const cancelled = data.lifecycle === "cancelled";
  const day = localDay(timezone, data.starts_at);
  const isToday = day === localDay(timezone);
  // A scan is taken on the session's own day alone.
  const scans = tab === "attendance" && isToday && !cancelled;
  const facts = [isToday ? "Today" : formatShortDay(timezone, data.starts_at), formatTime(timezone, data.starts_at), data.instructor?.name];

  return (
    <DetailFrame back={back}>
      {/* As tall with Scan as without, so the tabs stay under the pointer. */}
      <header className="flex min-h-12 items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <PageTitle>{title}</PageTitle>
            {badge}
            {cancelled && <StateBadge state="cancelled" />}
          </div>
          <p className="text-xs font-medium text-muted md:mt-0.5 md:text-sm md:font-normal" data-testid="session-facts">
            {facts.filter(Boolean).join(", ")}
          </p>
        </div>
        {scans && <ScanButton onClick={scan.openScan} />}
      </header>
      {stale && (
        <LoadFailure variant="inline" what="the page" sentence="Couldn't refresh. This may be out of date." onRetry={onChanged} className="my-2" />
      )}
      <UnderlineTabs
        id="session"
        label={title}
        tabs={[
          { value: "details", label: edited ? "Details, not saved" : "Details" },
          { value: "attendance", label: "Attendance" },
        ]}
        value={tab}
        onChange={open}
        onPage
      />
      {/* Both stay mounted, so an edit begun in one is still there after a look at the other. */}
      <div {...tabPanelProps("session", "details")} hidden={tab !== "details"} className="pt-4">
        {details}
      </div>
      {/* On a phone the list hangs from the tabs' own line. */}
      <div {...tabPanelProps("session", "attendance")} hidden={tab !== "attendance"} className="md:pt-4 max-md:[&>section]:border-t-0">
        <ClientList
          role={role}
          session={{ kind, id: data.id, name: title, starts_at: data.starts_at, cancelled }}
          table={table}
          canAdd={canAdd}
          waiting={waitlist?.waitlist.map((w) => w.entry_id)}
          waitlist={waitlist}
          canWorkWaitlist={canWorkWaitlist}
          initialFilter={search.get("filter") === "waitlist" && kind === "class" ? "waitlist" : undefined}
          onChanged={(t) => {
            setAnswered({ over: data.attendance, table: t });
            void onChanged();
          }}
          onStale={() => void onChanged()}
        />
      </div>
      {scans && scan.open && (
        <ScanPanel role={role} currentKey={`${kind}:${data.id}`} onScanned={onChanged} onClose={scan.closeScan} />
      )}
      {children}
    </DetailFrame>
  );
}
