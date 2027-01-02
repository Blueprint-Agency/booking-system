"use client";
// Who is on a class or private session: one row a client, each with a Status to
// change. The one list, on the Attendance page and the class page, in both
// portals.
//
// It is sized by its own width (an `@container`), since the sidebar takes some of
// the screen's. From 950px every fact is in the row. Narrower, the row holds what
// it has room for and the name opens the rest under it: from 640px six columns,
// and on a phone (a screen under `md`) the name over its package, and Status.

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Search } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ChangePackageDialog } from "@/components/attendance/change-package";
import { FilterPill } from "@/components/attendance/filter-pill";
import { Pager } from "@/components/attendance/pager";
import { StatusDialog, StatusMenu, type PendingChange } from "@/components/attendance/status-menu";
import { WaitlistRows } from "@/components/attendance/waitlist-rows";
import { AddMember } from "@/components/schedule/add-member";
import {
  askAgain,
  changeRefusal,
  changeStatus,
  filterPills,
  hasStarted,
  keepOrder,
  methodLabel,
  NONE,
  pageOf,
  rowMatches,
  rowsUnder,
  seenAtOnce,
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
import { expirationDate, packageLine, paymentType, remainingText, telHref } from "@/lib/roster-package";
import { timeClashOf, timeClashRefusal, withClashConfirm } from "@/lib/time-clash";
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
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 pl-4 pr-2",
  "md:@[640px]:grid-cols-[minmax(0,1.3fr)_94px_minmax(0,1.2fr)_88px_64px_96px] md:@[640px]:gap-x-4 md:px-6",
  "@[950px]:grid-cols-[minmax(0,1.27fr)_94px_minmax(0,1fr)_88px_62px_34px_96px_70px_90px]",
  "@[1080px]:grid-cols-[minmax(0,1.65fr)_94px_minmax(0,1.1fr)_88px_64px_36px_96px_88px_104px] @[1080px]:gap-x-6",
);
const COLUMN_COUNT = 9;
/** Cells of their own only from the width named. */
const WIDE = "hidden md:@[640px]:block";
const WIDEST = "hidden @[950px]:block";
/** Where there are columns, a row's words share the name's baseline: the room over them is the Status button's. */
const CELL = "min-w-0 md:@[640px]:pb-3";
/** Brought into view, it stops clear of the bars at the top and the foot of the screen. A touch screen's page keeps the foot's itself. */
const CLEAR_OF_BARS = "scroll-mt-16 scroll-mb-20 pointer-coarse:scroll-mb-0";

const LINK =
  "rounded-sm font-semibold text-accent hover:text-accent-deep hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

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
  const isClass = session.kind === "class";
  const unit: Unit = isClass ? "credit" : "session";
  const timezone = useStudioZone();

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
  const [error, setError] = useState<{ id: string; text: string; inDialog: boolean } | null>(null);
  const [announced, setAnnounced] = useState("");
  /** The one row whose details are open, where the list is too narrow for them. */
  const [openId, setOpenId] = useState<string | null>(null);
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
  // focus falls off it: it goes back, or to the row when its Status is only a word now.
  const section = useRef<HTMLElement>(null);
  const [saved, setSaved] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!saved || (document.activeElement && document.activeElement !== document.body)) return;
    const row = section.current?.querySelector<HTMLElement>(`[data-booking-id="${saved.id}"]`);
    (row?.querySelector<HTMLElement>("[role=combobox]") ?? row)?.focus({ preventScroll: true });
  }, [saved]);

  // Opening one client closes another, and a tall one above would take the row
  // just pressed off the screen with it.
  const [toggled, setToggled] = useState<{ id: string } | null>(null);
  useLayoutEffect(() => {
    if (toggled) show(section.current?.querySelector(`[data-booking-id="${toggled.id}"]`));
  }, [toggled]);
  function toggle(id: string) {
    setOpenId(openId === id ? null : id);
    setToggled({ id });
  }
  useLayoutEffect(() => {
    if (error && !error.inDialog) show(section.current?.querySelector("[data-testid=attendance-error]"));
  }, [error]);

  // A change refused because something had just changed is asked again as the list now has it.
  const asked = pending && error?.inDialog ? askAgain(pending, byId.get(pending.row.booking_id)) : pending;

  async function save({ row, choice }: PendingChange) {
    if (!api || savingId) return;
    setSavingId(row.booking_id);
    setError(null);
    try {
      const res = await withClashConfirm("class", timezone, (extra) => changeStatus(api, role, row, choice, extra));
      setSaved({ id: row.booking_id });
      setPending(null);
      setAnnounced(`${row.name} is now ${STATUS_LABEL[res.status]}.`);
      onChanged(res.attendance);
    } catch (e) {
      const inDialog = choice.confirm;
      if (!inDialog) setSaved({ id: row.booking_id });
      const clash = timeClashOf(e);
      const text = clash ? timeClashRefusal(clash, timezone) : changeRefusal(e);
      setError({ id: row.booking_id, text: inDialog ? text : `${row.name}: ${text}`, inDialog });
      onStale();
    } finally {
      setSavingId(null);
    }
  }

  function change(row: AttendanceRow, choice: StatusChoice) {
    setError(null);
    const asking = { row, choice, started: hasStarted(session.starts_at) };
    if (choice.confirm) setPending(asking);
    else void save(asking);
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

  /** A phone then says only how many there are, in place of the search and the filters. */
  const plain = isClass && seenAtOnce(table, waiting.length, filter, query);
  const term = query.trim();
  const refused = error && !error.inDialog && (
    <p role="alert" data-testid="attendance-error" className={cn(CLEAR_OF_BARS, "mx-4 my-2.5 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error md:mx-6")}>
      {error.text}
    </p>
  );
  // Under the row it is about, which may be far down the page; over the list once that row is not shown.
  const refusedRow = refused && filter !== "waitlist" ? shown.items.find((r) => r.booking_id === error.id) : undefined;
  const head = (by: AttendanceSort, label: string, className?: string) => (
    <Head className={className} sorted={sort.by === by ? (sort.down ? "descending" : "ascending") : "none"} onSort={() => sortBy(by)}>
      {label}
    </Head>
  );

  return (
    <section
      ref={section}
      // Edge to edge on a phone, where a card's own sides would only take room.
      className="@container min-w-0 scroll-mt-16 border-y border-border bg-card max-md:-mx-gutter md:rounded-xl md:border"
      aria-label={`Clients of ${session.name}`}
      data-testid="client-list"
    >
      {(isClass || canAdd) && (
        // One wrapping row: Add's search and what it says each take a whole line of it.
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 md:px-6 md:py-3">
          {plain && (
            <p className="min-w-0 flex-1 text-sm font-medium text-muted md:hidden">
              {everyone.length > 0 && `${everyone.length} client${everyone.length === 1 ? "" : "s"}`}
            </p>
          )}
          {isClass && (
            <div
              role="group"
              aria-label="Show"
              data-testid="client-filters"
              className={cn(
                "no-scrollbar -mx-4 flex min-w-0 basis-[calc(100%+var(--spacing)*8)] gap-2 overflow-x-auto px-4 py-1 @max-[950px]:order-2 md:-mx-6 md:basis-[calc(100%+var(--spacing)*12)] md:px-6 @[950px]:mx-0 @[950px]:flex-1 @[950px]:basis-0 @[950px]:px-0 md:pointer-coarse:py-2",
                plain && "max-md:hidden",
              )}
            >
              {filterPills(table, waiting.length, filter).map((f) => (
                <FilterPill key={f.value} pressed={f.value === filter} count={f.count} data-filter={f.value} onClick={() => choose(f.value)}>
                  {f.label}
                </FilterPill>
              ))}
            </div>
          )}
          {isClass && (
            // Never while it is typed in: emptying it must not take it, and the keyboard, away.
            <div className={cn("relative min-w-0 flex-1 @[950px]:w-[190px] @[950px]:flex-none", plain && "max-md:not-focus-within:hidden")}>
              <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-muted md:h-4 md:w-4" />
              <input
                type="search"
                aria-label="Search clients by name or booking code"
                placeholder="Search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(0);
                }}
                className="h-11 w-full rounded-lg border-0 bg-paper pl-10 pr-3 text-sm text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-10"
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
      {!refusedRow && refused}

      {filter === "waitlist" ? (
        <WaitlistRows
          role={role}
          classId={session.id}
          startsAt={session.starts_at}
          read={waitlist}
          waiting={waiting.join()}
          canAct={canWorkWaitlist}
          query={term}
          onChanged={onStale}
        />
      ) : found.length === 0 ? (
        <p className="px-4 py-6 text-center md:py-9 text-sm text-muted">
          {term ? `No one matches “${term}”.` : session.cancelled ? `This ${isClass ? "class" : "session"} was cancelled.` : "No clients"}
        </p>
      ) : (
        <>
          {/* Rows of a grid are not rows of a table to a screen reader, so each part says what it is. */}
          <table
            role="table"
            aria-label={`Clients of ${session.name}`}
            // With no pages under it, its last row's tint follows the card's corners.
            className={cn("block text-sm text-ink", shown.pages < 2 && "md:overflow-clip md:rounded-b-xl")}
          >
            <thead role="rowgroup" className={cn(WIDE, "border-b border-border text-xs text-muted")}>
              <tr role="row" className={cn(COLUMNS, "min-h-[42px] items-center")}>
                {head("name", "Client")}
                <Head>Booking code</Head>
                {head("package", "Package")}
                {head("expires", "Expires")}
                {head("left", "Left")}
                <Head className={WIDEST}>Visits</Head>
                {head("status", "Status")}
                <Head className={WIDEST}>Method</Head>
                {head("updated", "Updated", WIDEST)}
              </tr>
            </thead>
            <tbody role="rowgroup" className="block">
              {shown.items.map((row) => (
                <ClientRow
                  key={row.booking_id}
                  role={role}
                  row={row}
                  startsAt={session.starts_at}
                  status={status(row)}
                  refused={refusedRow === row && refused}
                  open={openId === row.booking_id}
                  onToggle={() => toggle(row.booking_id)}
                  // An Admin's to change, and only for a class a package paid for.
                  onPackage={role === "admin" && isClass && row.package ? () => setPackageOf(row) : undefined}
                />
              ))}
            </tbody>
          </table>
          <Pager shown={shown} total={found.length} onPage={setPage} list={section} />
        </>
      )}

      <StatusDialog
        pending={asked}
        role={role}
        unit={unit}
        busy={savingId !== null}
        error={error?.inDialog ? error.text : null}
        onConfirm={() => {
          if (!asked) return;
          setPending(asked);
          void save(asked);
        }}
        onShow={(code) => {
          setPending(null);
          setError(null);
          choose("all");
          setQuery(code);
        }}
        onClose={() => {
          setPending(null);
          setError(null);
        }}
      />
      <ChangePackageDialog row={packageOf} session={session} onClose={() => setPackageOf(null)} onStale={onStale} />
      <p role="status" className="sr-only">
        {announced}
      </p>
    </section>
  );
}

/** Scrolls no further than it takes, and not at all when it is in sight. */
const show = (el: Element | null | undefined) => el?.scrollIntoView({ block: "nearest", behavior: "instant" });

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
    <th role="columnheader" scope="col" aria-sort={sorted} className={cn("min-w-0 whitespace-nowrap text-left font-medium", className)}>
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

function ClientRow({
  role,
  row,
  startsAt,
  status,
  refused,
  open,
  onToggle,
  onPackage,
}: {
  role: StaffRole;
  row: AttendanceRow;
  startsAt: string;
  status: ReactNode;
  /** Why a change just tried here was refused: next to the Status, over the details. */
  refused: ReactNode;
  /** Whether what the row has no room for is shown under it. */
  open: boolean;
  onToggle: () => void;
  /** Opens Change package, where this reader may change what paid. */
  onPackage?: () => void;
}) {
  const timezone = useStudioZone();
  const detailsId = useId();
  const expiry = expirationDate(timezone, row.package);
  const pays = paymentType(row.source, row.package, row.covered_by);
  const left = remainingText(row.package);
  const line = packageLine(timezone, row);
  const { who, when } = updatedByParts(timezone, row.change, startsAt);
  const method = methodLabel(row.change?.method);
  // An Instructor's response has no way to reach a client, and says nothing of it.
  const { phone, email } = row.contact ?? {};
  // Where the credit went.
  const outcome = row.cancellation?.outcome_line;
  // In a tab of its own, so the list keeps its place, and an edit not saved stays.
  const profile = { href: `/admin/customers/${row.client_id}`, target: "_blank", rel: "noopener noreferrer" };
  return (
    <>
      <tr
        role="row"
        tabIndex={-1}
        data-testid="attendance-row"
        data-booking-id={row.booking_id}
        data-booking-code={row.code}
        data-status={row.status}
        className={cn(
          COLUMNS,
          CLEAR_OF_BARS,
          "relative min-h-[68px] items-center border-t border-border/70 first:border-t-0 hover:bg-paper/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
          "md:@[640px]:min-h-0 md:@[640px]:items-baseline md:@[640px]:py-1",
        )}
      >
        <td
          role="cell"
          className={cn(CELL, "relative self-stretch content-center py-2 md:@[640px]:self-auto md:@[640px]:pt-0")}
        >
          {/* Its press reaches over the line under it: on a phone the whole left of the row opens the details. */}
          <button
            type="button"
            data-compact
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            className="block max-w-full break-words rounded-sm text-left text-sm font-semibold text-ink after:absolute after:inset-0 after:content-[''] hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:after:-top-3 @[950px]:hidden"
          >
            <Opens turned={open}>{row.name}</Opens>
          </button>
          <span
            data-testid="client-package-line"
            className={cn("block break-words text-xs font-medium md:@[640px]:hidden", line.warn ? "text-error" : "text-muted")}
          >
            {line.text}
          </span>
          <div className={cn(WIDEST, "break-words")}>
            {role === "admin" ? (
              // On a touch screen this and the phone under it answer a thumb 44px tall each, and meet halfway between.
              <a
                {...profile}
                aria-label={`${row.name}, profile, opens in a new tab`}
                className={cn(
                  LINK,
                  "text-ink hover:text-accent pointer-coarse:relative pointer-coarse:block pointer-coarse:w-fit pointer-coarse:min-w-tap",
                  "pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-top-[15px] pointer-coarse:after:-bottom-[9px] pointer-coarse:after:content-['']",
                )}
              >
                {row.name}
              </a>
            ) : (
              <span className="font-semibold">{row.name}</span>
            )}
            {phone && (
              <a
                href={telHref(phone)}
                aria-label={`Call ${phone}`}
                className={cn(
                  LINK,
                  "mt-0.5 block w-fit text-xs font-normal tabular-nums text-muted pointer-coarse:relative pointer-coarse:mt-[18px]",
                  "pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-top-[9px] pointer-coarse:after:-bottom-[19px] pointer-coarse:after:content-['']",
                )}
              >
                {phone}
              </a>
            )}
            {email && (
              <span className="mt-0.5 block text-xs text-muted pointer-coarse:mt-[19px]">
                <Email address={email} />
              </span>
            )}
          </div>
        </td>
        <td role="cell" className={cn(WIDE, CELL, "whitespace-nowrap tabular-nums text-muted")}>{row.code}</td>
        <td role="cell" className={cn(WIDE, CELL, "break-words", outcome && "@[950px]:pb-9.5")}>
          {onPackage ? (
            <button
              type="button"
              data-compact
              onClick={onPackage}
              aria-haspopup="dialog"
              aria-label={`${pays}, Change package for ${row.name}`}
              className="tap-area block max-w-full break-words rounded-sm text-left hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Opens>{pays}</Opens>
            </button>
          ) : (
            <span className="block">{pays}</span>
          )}
          {outcome && (
            // Said of the package, and as long as a sentence: it runs on under the columns after, in room this cell keeps.
            <span data-testid="client-outcome" className={cn(WIDEST, "absolute mt-2 text-xs text-muted")}>
              <span className="sr-only">Cancelled: </span>
              {outcome}
            </span>
          )}
        </td>
        <td role="cell" className={cn(WIDE, CELL, "whitespace-nowrap tabular-nums", expiry.warn && "font-semibold text-error")}>{expiry.text}</td>
        <td role="cell" className={cn(WIDE, CELL, "tabular-nums")}>{left}</td>
        <td role="cell" className={cn(WIDEST, CELL, "tabular-nums")}>{row.visits}</td>
        <td role="cell" className="min-w-0 md:@[640px]:-mx-2">{status}</td>
        <td role="cell" className={cn(WIDEST, CELL, "text-muted")}>{method}</td>
        <td role="cell" className={cn(WIDEST, CELL, "break-words text-muted")}>
          {who}
          {when && <span className={cn("block tabular-nums", who && "mt-0.5 text-xs")}>{when}</span>}
          {!who && !when && NONE}
        </td>
      </tr>
      {refused && (
        <tr role="row" className="block">
          <td role="cell" colSpan={COLUMN_COUNT} aria-colspan={COLUMN_COUNT} className="block">
            {refused}
          </td>
        </tr>
      )}
      {open && (
        <tr role="row" id={detailsId} data-testid="client-details" className="block bg-paper @[950px]:hidden">
          <td role="cell" colSpan={COLUMN_COUNT} aria-colspan={COLUMN_COUNT} className="block px-4 py-4 md:px-6">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-4 text-sm text-ink md:@[640px]:grid-cols-4">
              <Fact name="Package" className="col-span-2 md:@[640px]:hidden">
                <span className="flex items-baseline gap-3">
                  <span className="min-w-0 break-words">{pays}</span>
                  {onPackage && (
                    <button
                      type="button"
                      onClick={onPackage}
                      aria-haspopup="dialog"
                      aria-label={`Change package for ${row.name}`}
                      className={cn(LINK, "-my-3 min-h-tap shrink-0")}
                    >
                      Change
                    </button>
                  )}
                </span>
              </Fact>
              <Fact name="Left" className="md:@[640px]:hidden">{left}</Fact>
              <Fact name="Expires" className="md:@[640px]:hidden">
                <span className={cn(expiry.warn && "font-semibold text-error")}>{expiry.text}</span>
              </Fact>
              <Fact name="Booking code" className="md:@[640px]:hidden">{row.code}</Fact>
              <Fact name="Visits">{row.visits}</Fact>
              {phone && (
                <Fact name="Phone" className="max-md:col-span-2 md:order-1">
                  <a href={telHref(phone)} aria-label={`Call ${phone}`} className={cn(LINK, "relative after:absolute after:-inset-3 after:content-['']")}>
                    {phone}
                  </a>
                </Fact>
              )}
              {email && (
                <Fact name="Email" className="col-span-2 md:order-1 md:@[640px]:col-span-3">
                  <Email address={email} />
                </Fact>
              )}
              <Fact name="Method">{method}</Fact>
              <Fact name="Updated" className="md:@[640px]:col-span-2">{updatedByText(timezone, row.change, startsAt)}</Fact>
              {outcome && (
                <Fact name="Cancelled" className="col-span-full md:order-2">
                  {outcome}
                </Fact>
              )}
            </dl>
            {role === "admin" && (
              <a {...profile} aria-label="Profile, opens in a new tab" className={cn(LINK, "-mb-3 mt-1 inline-flex min-h-tap items-center text-sm")}>
                Profile
              </a>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function Fact({ name, className, children }: { name: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-xs text-muted">{name}</dt>
      <dd className="mt-0.5 break-words tabular-nums">{children}</dd>
    </div>
  );
}

/** In full, on more lines where it must be: broken before the @ or a dot, and inside a word only when one is too long for a line. */
function Email({ address }: { address: string }) {
  return (
    <span className="break-words">
      {address.split(/(?=[@.])/).map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </span>
  );
}

/** Words that open something, and their arrow: it stands in room the last word keeps for it, so it never wraps alone. */
function Opens({ turned = false, children }: { turned?: boolean; children: ReactNode }) {
  return (
    <>
      <span className="pr-5">{children}</span>
      <ChevronDown aria-hidden className={cn("-ml-3.5 inline h-3.5 w-3.5 align-[-0.125em] text-muted", turned && "rotate-180")} />
    </>
  );
}
