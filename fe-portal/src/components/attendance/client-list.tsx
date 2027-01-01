"use client";
// Who is on a class or private session: one row a client, each with a Status to
// change. The one list, on the Attendance page and the class page, in both
// portals. Everything else about a booking is in the panel its name opens.
//
// Sized by its own width (an `@container`), never the screen's: the sidebar
// takes some of it. From 930px it has all seven columns; from 640px all but
// Updated; below that, a phone, a row is the name over its package, and Status.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Search } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { BookingHistoryDialog } from "@/components/attendance/booking-history";
import { ChangePackageDialog } from "@/components/attendance/change-package";
import { ClientPanel } from "@/components/attendance/client-panel";
import { Pager } from "@/components/attendance/pager";
import { StatusDialog, StatusMenu, type PendingChange } from "@/components/attendance/status-menu";
import { WaitlistRows } from "@/components/attendance/waitlist-rows";
import { AddMember } from "@/components/schedule/add-member";
import {
  changeRefusal,
  changeStatus,
  filterPills,
  keepOrder,
  NONE,
  pageOf,
  rowMatches,
  rowsUnder,
  sortRows,
  STATUS_LABEL,
  updatedByParts,
  updatedByText,
  type AttendanceFilter,
  type AttendanceRow,
  type AttendanceSort,
  type AttendanceTable,
  type StatusChoice,
  type Unit,
} from "@/lib/attendance-table";
import type { StaffRole } from "@/lib/class-seats";
import type { ClassWaitlist } from "@/lib/class-waitlist";
import { expirationDate, packageLine, paymentType, remainingText } from "@/lib/roster-package";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

/** The class or private session a list is of. */
export interface ListSession {
  kind: "class" | "pt";
  id: string;
  name: string;
  starts_at: string;
  cancelled: boolean;
}

/** Every row is a grid of the same template, so the columns line up however long a name is. */
const COLUMNS = cn(
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 pl-4 pr-2",
  "@[640px]:grid-cols-[minmax(0,1.3fr)_88px_minmax(0,1.2fr)_92px_70px_118px] @[640px]:px-6",
  "@[930px]:grid-cols-[minmax(0,1.35fr)_96px_minmax(0,1.2fr)_96px_76px_124px_minmax(0,1fr)] @[930px]:gap-x-4",
);
/** Cells of their own only from the width named. */
const WIDE = "hidden @[640px]:block";
const WIDEST = "hidden @[930px]:block";

export function ClientList({
  role,
  session,
  table,
  canAdd,
  waiting = [],
  waitlist,
  canWorkWaitlist = false,
  initialFilter,
  onChanged,
  onStale,
  onAdding,
}: {
  role: StaffRole;
  session: ListSession;
  table: AttendanceTable;
  /** Whether Add is offered (`offersAddMember`). */
  canAdd: boolean;
  /** Who waits for a place on the class, in order, by waitlist entry. */
  waiting?: readonly string[];
  /** The waitlist itself, where the page has read it. Without it the list reads it when it is opened. */
  waitlist?: ClassWaitlist;
  /** Whether clients may be added from the waitlist or taken off it. */
  canWorkWaitlist?: boolean;
  /** The filter a link opens the list on. */
  initialFilter?: AttendanceFilter;
  /** A status was changed: the session's list as the server now has it. */
  onChanged: (table: AttendanceTable) => void;
  /** Someone was added, or what is on screen may be out of date: read it again. */
  onStale: () => void;
  onAdding?: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const isClass = session.kind === "class";
  const unit: Unit = isClass ? "credit" : "session";

  const [filter, setFilter] = useState<AttendanceFilter>(
    // A cancelled class opens on who was booked.
    () => initialFilter ?? (isClass && table.rows.length === 0 && table.cancelled.length > 0 ? "cancelled" : "all"),
  );
  const [sort, setSort] = useState<{ by: AttendanceSort; down: boolean }>({ by: "name", down: false });
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  /** The bookings listed, in order, kept as they stand while the list changes (`keepOrder`). Null to start afresh. */
  const [order, setOrder] = useState<readonly string[] | null>(null);

  const [pending, setPending] = useState<PendingChange | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; inDialog: boolean } | null>(null);
  const [announced, setAnnounced] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [historyOf, setHistoryOf] = useState<AttendanceRow | null>(null);
  const [packageOf, setPackageOf] = useState<AttendanceRow | null>(null);

  const everyone = [...table.rows, ...table.cancelled];
  const byId = new Map(everyone.map((r) => [r.booking_id, r]));
  // A private session's one or two have no filters, so its cancelled bookings are in the list.
  const under = isClass ? rowsUnder(table, filter) : everyone;
  const rebooked = new Set(table.rows.map((r) => r.client_id));
  const listed = keepOrder(
    order,
    sortRows(under, sort.by, sort.down).map((r) => r.booking_id),
    (id) => {
      const row = byId.get(id);
      // Booked on again since, they have a row of their own.
      return !!row && !(filter === "all" && isClass && !table.rows.includes(row) && rebooked.has(row.client_id));
    },
  );
  if (listed !== order) setOrder(listed);
  const found = listed.map((id) => byId.get(id)!).filter((row) => rowMatches(row, query));
  const shown = pageOf(found, page);

  function choose(to: AttendanceFilter) {
    setFilter(to);
    setOrder(null);
    setPage(0);
  }
  // A link to a filter followed while the list is already up, as from the bell.
  const [linked, setLinked] = useState(initialFilter);
  if (linked !== initialFilter) {
    setLinked(initialFilter);
    if (initialFilter) choose(initialFilter);
  }
  function sortBy(by: AttendanceSort) {
    setSort((s) => ({ by, down: s.by === by && !s.down }));
    setOrder(null);
    setPage(0);
  }

  // The control that was pressed is disabled while its change is saved, and
  // focus falls off it: it goes back, to the panel's while that is open.
  const section = useRef<HTMLElement>(null);
  const [saved, setSaved] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!saved || (document.activeElement && document.activeElement !== document.body)) return;
    const panel = document.querySelector<HTMLElement>("[data-testid=client-panel]");
    const at = panel ?? section.current?.querySelector(`[data-booking-id="${saved.id}"]`);
    (at?.querySelector<HTMLElement>("[role=combobox]") ?? at?.querySelector<HTMLElement>("button"))?.focus({
      preventScroll: true,
    });
  }, [saved]);

  async function save({ row, choice }: PendingChange) {
    if (!api || savingId) return;
    setSavingId(row.booking_id);
    setError(null);
    try {
      const res = await changeStatus(api, role, row, choice.to);
      setSaved({ id: row.booking_id });
      setPending(null);
      setAnnounced(`${row.name} is now ${STATUS_LABEL[res.status]}.`);
      onChanged(res.attendance);
    } catch (e) {
      const inDialog = choice.confirm;
      setError({ text: inDialog ? changeRefusal(e) : `${row.name}: ${changeRefusal(e)}`, inDialog });
      onStale();
    } finally {
      setSavingId(null);
    }
  }

  function change(row: AttendanceRow, choice: StatusChoice) {
    setError(null);
    if (choice.confirm) setPending({ row, choice });
    else void save({ row, choice });
  }
  const status = (row: AttendanceRow) => (
    <StatusMenu
      row={row}
      unit={unit}
      busy={savingId === row.booking_id}
      locked={savingId !== null}
      onChoose={(choice) => change(row, choice)}
    />
  );

  const open = openId ? byId.get(openId) : undefined;
  const term = query.trim();
  const refused = error && !error.inDialog && (
    <p role="alert" data-testid="attendance-error" className="mx-4 my-2.5 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error">
      {error.text}
    </p>
  );
  const head = (by: AttendanceSort, label: string, className?: string) => (
    <Head className={className} sorted={sort.by === by ? (sort.down ? "descending" : "ascending") : "none"} onSort={() => sortBy(by)}>
      {label}
    </Head>
  );

  return (
    <section
      ref={section}
      // Edge to edge on a phone, where a card's own sides would only take room.
      className="@container min-w-0 scroll-mt-16 border-y border-border bg-card max-sm:-mx-4 sm:rounded-xl sm:border"
      aria-label={`Clients of ${session.name}`}
      data-testid="client-list"
    >
      {(isClass || canAdd) && (
        // One wrapping row: Add's search and what it says each take a whole line of it.
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 @[640px]:px-6">
          {isClass && (
            <div
              role="group"
              aria-label="Show"
              data-testid="client-filters"
              className="no-scrollbar -mx-4 flex min-w-0 basis-[calc(100%+2rem)] gap-2 overflow-x-auto px-4 py-1 @max-[930px]:order-2 @[640px]:-mx-6 @[640px]:basis-[calc(100%+3rem)] @[640px]:px-6 @[930px]:mx-0 @[930px]:flex-1 @[930px]:basis-0 @[930px]:px-0"
            >
              {filterPills(table, waiting.length, filter).map((f) => {
                const chosen = f.value === filter;
                return (
                  <button
                    key={f.value}
                    type="button"
                    aria-pressed={chosen}
                    data-filter={f.value}
                    onClick={() => choose(f.value)}
                    className={cn(
                      "relative flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border pl-3.5 pr-2 text-[14px] transition-colors after:absolute after:inset-x-0 after:-inset-y-[3px] after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1",
                      chosen ? "border-accent bg-accent font-semibold text-white" : "border-border bg-card font-medium text-ink hover:border-accent",
                    )}
                  >
                    {f.label}
                    <span
                      className={cn(
                        "min-w-[24px] rounded-full px-1.5 py-0.5 text-center text-sm font-semibold tabular-nums",
                        chosen ? "bg-white/20 text-white" : "bg-paper text-muted",
                      )}
                    >
                      {f.count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {isClass && (
            <div className="relative min-w-0 flex-1 @[930px]:w-[190px] @[930px]:flex-none">
              <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-muted" />
              <input
                type="search"
                aria-label="Search clients by name or booking code"
                placeholder="Search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(0);
                }}
                className="h-[44px] w-full rounded-lg border-0 bg-paper pl-10 pr-3 text-[16px] text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:text-[14px] pointer-coarse:text-[16px]"
              />
            </div>
          )}
          {canAdd && (
            <AddMember
              role={role}
              classId={session.id}
              startsAt={session.starts_at}
              onOpen={onAdding}
              onBooked={() => {
                // A search or a filter left on could hide the row just added.
                setQuery("");
                choose("all");
                onStale();
              }}
            />
          )}
        </div>
      )}
      {refused}

      {filter === "waitlist" ? (
        <WaitlistRows
          role={role}
          classId={session.id}
          read={waitlist}
          waiting={waiting.join()}
          canAct={canWorkWaitlist}
          query={term}
          onChanged={onStale}
        />
      ) : found.length === 0 ? (
        <p className="px-4 py-9 text-center text-[14px] text-muted">
          {term ? `No one matches “${term}”.` : session.cancelled ? `This ${isClass ? "class" : "session"} was cancelled.` : "No clients"}
        </p>
      ) : (
        <>
          {/* Rows of a grid are not rows of a table to a screen reader, so each part says what it is. */}
          <table role="table" aria-label={`Clients of ${session.name}`} className="block text-[14px] text-ink">
            <thead role="rowgroup" className={cn(WIDE, "border-b border-border text-sm text-muted")}>
              <tr role="row" className={cn(COLUMNS, "min-h-[42px]")}>
                {head("name", "Client")}
                <Head>Booking code</Head>
                {head("package", "Package")}
                {head("expires", "Expires")}
                {head("left", "Left")}
                {head("status", "Status")}
                {head("updated", "Updated", WIDEST)}
              </tr>
            </thead>
            <tbody role="rowgroup" className="block">
              {shown.items.map((row) => (
                <ClientRow key={row.booking_id} row={row} startsAt={session.starts_at} status={status(row)} onOpen={() => setOpenId(row.booking_id)} timezone={timezone} />
              ))}
            </tbody>
          </table>
          <Pager shown={shown} total={found.length} onPage={setPage} list={section} />
        </>
      )}

      {open && (
        <ClientPanel
          role={role}
          row={open}
          startsAt={session.starts_at}
          status={status(open)}
          // An Admin's to change, and only for a class a package paid for.
          onPackage={role === "admin" && isClass && open.package ? () => setPackageOf(open) : undefined}
          onHistory={() => setHistoryOf(open)}
          onClose={() => setOpenId(null)}
        >
          {refused}
        </ClientPanel>
      )}
      <StatusDialog
        pending={pending}
        unit={unit}
        busy={savingId !== null}
        error={error?.inDialog ? error.text : null}
        onConfirm={() => pending && void save(pending)}
        onClose={() => {
          setPending(null);
          setError(null);
        }}
      />
      <BookingHistoryDialog role={role} row={historyOf} onClose={() => setHistoryOf(null)} />
      <ChangePackageDialog row={packageOf} session={session} onClose={() => setPackageOf(null)} onStale={onStale} />
      <p role="status" className="sr-only">
        {announced}
      </p>
    </section>
  );
}

function Head({
  className,
  children,
  sorted,
  onSort,
}: {
  className?: string;
  children: ReactNode;
  /** Whether the rows are in this column's order. Left out, the column does not sort. */
  sorted?: "ascending" | "descending" | "none";
  onSort?: () => void;
}) {
  return (
    <th role="columnheader" scope="col" aria-sort={sorted} className={cn("min-w-0 whitespace-nowrap text-left font-normal", className)}>
      {onSort ? (
        <button
          type="button"
          data-compact
          onClick={onSort}
          className={cn(
            "-mx-1 inline-flex min-h-[40px] items-center gap-1 rounded-sm px-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:min-h-tap",
            sorted !== "none" && "font-semibold text-ink",
          )}
        >
          {children}
          {sorted === "ascending" && <ArrowUp aria-hidden className="h-3.5 w-3.5" />}
          {sorted === "descending" && <ArrowDown aria-hidden className="h-3.5 w-3.5" />}
        </button>
      ) : (
        children
      )}
    </th>
  );
}

const CUT = "block truncate";

function ClientRow({
  row,
  startsAt,
  status,
  timezone,
  onOpen,
}: {
  row: AttendanceRow;
  startsAt: string;
  status: ReactNode;
  timezone: string;
  onOpen: () => void;
}) {
  const expiry = expirationDate(timezone, row.package);
  const pays = paymentType(row.source, row.package, row.covered_by);
  const line = packageLine(timezone, row);
  const { who, when } = updatedByParts(timezone, row.change, startsAt);
  return (
    <tr
      role="row"
      data-testid="attendance-row"
      data-booking-id={row.booking_id}
      data-booking-code={row.code}
      data-status={row.status}
      className={cn(COLUMNS, "min-h-[72px] border-b border-border/70 last:border-b-0 hover:bg-paper/60 @[640px]:min-h-[58px]")}
    >
      <td role="cell" className="relative min-w-0 self-stretch content-center py-2">
        {/* Its press reaches over the line under it: on a phone the whole left of the row opens the panel. */}
        <button
          type="button"
          data-compact
          onClick={onOpen}
          aria-haspopup="dialog"
          title={row.name}
          className="block max-w-full truncate rounded-sm text-left text-[15px] font-semibold text-ink after:absolute after:inset-0 after:content-[''] hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent @max-[640px]:text-[16px]"
        >
          {row.name}
        </button>
        <span
          data-testid="client-package-line"
          className={cn(CUT, "mt-0.5 text-[14px] @[640px]:hidden", line.warn ? "font-semibold text-error" : "text-muted")}
        >
          {line.text}
        </span>
      </td>
      <td role="cell" className={cn(WIDE, "min-w-0 whitespace-nowrap tabular-nums text-muted")}>{row.code}</td>
      <td role="cell" className={cn(WIDE, "min-w-0")}>
        <span className={CUT} title={pays}>{pays}</span>
      </td>
      <td role="cell" className={cn(WIDE, "min-w-0 whitespace-nowrap tabular-nums", expiry.warn && "font-semibold text-error")}>{expiry.text}</td>
      <td role="cell" className={cn(WIDE, "min-w-0 tabular-nums")}>{remainingText(row.package)}</td>
      <td role="cell" className="min-w-0 @[640px]:-ml-2">{status}</td>
      <td role="cell" className={cn(WIDEST, "min-w-0 text-muted")}>
        {/* A long name is cut short before the time is. */}
        <span className="flex" title={updatedByText(timezone, row.change, startsAt)}>
          {who && <span className="truncate">{when ? `${who},` : who}</span>}
          {when && <span className="shrink-0 whitespace-pre tabular-nums">{who ? ` ${when}` : when}</span>}
          {!who && !when && NONE}
        </span>
      </td>
    </tr>
  );
}
