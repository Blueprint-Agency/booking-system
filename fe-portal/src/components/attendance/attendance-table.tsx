"use client";
// A session's attendance: one row per member, each with an editable Status.
// The same table on the Attendance page and the class page, in both portals.
//
// Sized by its own width (an `@container`), never the screen's: the sidebar
// takes some of it. An Admin's has twelve columns from 1120px, one line a row;
// an Instructor's, without Email and Phone, has its ten from 960px. Below that
// Method and Updated by go under Status; below 900px the booking code goes
// under the name, and the package's date and what is left under the package;
// below 600px, a phone, each row is the name over its package and booking code,
// with Status at the right and the rest in a menu. One row in the document at
// every width, so what is read aloud and what is tabbed through are what is seen.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, ArrowUpDown, ChevronRight, Mail } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { BookingHistoryDialog } from "@/components/attendance/booking-history";
import { CutText } from "@/components/attendance/cut-text";
import { StatusDialog, StatusMenu, type PendingChange } from "@/components/attendance/status-menu";
import { AddMember } from "@/components/schedule/add-member";
import { ActionsMenu, Button, Input, SelectMenu, type MenuAction } from "@/components/ui";
import { Link } from "@/components/ui/link";
import {
  blockedDetail,
  changeRefusal,
  changeStatus,
  filterTabs,
  heldByFilter,
  methodLabel,
  NONE,
  rowMatches,
  sortRows,
  STATUS_LABEL,
  updatedByParts,
  updatedByText,
  type AttendanceFilter,
  type AttendanceRow,
  type AttendanceSort,
  type AttendanceTable as Table,
  type StatusChoice,
  type Unit,
} from "@/lib/attendance-table";
import type { StaffRole } from "@/lib/class-seats";
import { formatTime } from "@/lib/formatters";
import { expirationDate, leftAndExpiry, paymentType, remainingText, telHref } from "@/lib/roster-package";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

/** The class or private session a table is of. */
export interface AttendanceSession {
  kind: "class" | "pt";
  id: string;
  name: string;
  starts_at: string;
  ends_at: string;
  instructor: string | null;
  place: string | null;
  cancelled: boolean;
}

/**
 * The columns at each width, an Instructor's without Email and Phone. Every row
 * is a grid of the same template, so the columns line up however long a name is:
 * the name, the package and Updated by share what the fixed ones leave.
 */
const COLUMNS: Record<StaffRole, string> = {
  admin: cn(
    "grid-cols-[minmax(0,1fr)_116px_44px]",
    "@[600px]:grid-cols-[22px_minmax(0,1fr)_40px_44px_100px_minmax(0,1.15fr)_128px]",
    "@[900px]:grid-cols-[22px_minmax(0,1.15fr)_80px_40px_40px_98px_minmax(0,1fr)_88px_68px_128px]",
    "@[1120px]:grid-cols-[22px_minmax(0,1.15fr)_86px_38px_36px_96px_minmax(0,1fr)_96px_70px_118px_90px_minmax(0,1.05fr)]",
  ),
  instructor: cn(
    "grid-cols-[minmax(0,1fr)_116px_44px]",
    "@[600px]:grid-cols-[22px_minmax(0,1fr)_44px_minmax(0,1.15fr)_128px]",
    "@[900px]:grid-cols-[22px_minmax(0,1.15fr)_80px_44px_minmax(0,1fr)_88px_68px_128px]",
    "@[960px]:grid-cols-[22px_minmax(0,1.15fr)_86px_38px_minmax(0,1fr)_96px_70px_118px_90px_minmax(0,1.05fr)]",
  ),
};
const ROW = "grid items-center gap-x-2 px-3.5";
/** Cells of their own only from the width named; the row says the same another way below it. */
const FROM_600 = "hidden @[600px]:block";
const FROM_900 = "hidden @[900px]:block";
/** Every column has its own place. */
const WIDE: Record<StaffRole, string> = { admin: "hidden @[1120px]:block", instructor: "hidden @[960px]:block" };
const NOT_WIDE: Record<StaffRole, string> = { admin: "@[1120px]:hidden", instructor: "@[960px]:hidden" };

const SORT_LABEL: Record<AttendanceSort, string> = { name: "Client name", attended: "Attended order" };

export function AttendanceTable({
  role,
  session,
  table,
  canAdd,
  heading = true,
  profileInNewTab = false,
  children,
  onChanged,
  onRefused,
  onAdding,
  onAdded,
}: {
  role: StaffRole;
  session: AttendanceSession;
  table: Table;
  /** Whether Add member is offered (`offersAddMember`). */
  canAdd: boolean;
  /** The session's name, time, teacher and room over the table. Off where the page is the session's own and says them. */
  heading?: boolean;
  /** The Attendance page opens a member's profile beside it, so the desk keeps its place. */
  profileInNewTab?: boolean;
  /** Under the table and its cancelled bookings: who is waiting for a place. */
  children?: ReactNode;
  /** A status was changed: the session's table as the server now has it. */
  onChanged: (table: Table) => void;
  /** A change was refused, so what is on screen may be out of date: read it again. */
  onRefused: () => void;
  onAdding?: () => void;
  onAdded: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [sort, setSort] = useState<AttendanceSort>("name");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AttendanceFilter>("all");
  /** The rows the filter has shown since it was pressed (`heldByFilter`). */
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; inDialog: boolean } | null>(null);
  const [announced, setAnnounced] = useState("");
  const [historyOf, setHistoryOf] = useState<AttendanceRow | null>(null);

  const isClass = session.kind === "class";
  const unit: Unit = isClass ? "credit" : "session";
  const heldNow = filter === "all" ? held : heldByFilter(table.rows, filter, held);
  if (heldNow !== held) setHeld(heldNow);
  const filtered = filter === "all" ? table.rows : table.rows.filter((r) => heldNow.has(r.booking_id));
  const shown = sortRows(filtered, sort).filter((row) => rowMatches(row, query));
  /** Changed since the filter was pressed, and still here. */
  const moved = filter === "all" ? 0 : shown.filter((r) => r.status !== filter).length;
  const sortable = isClass && table.rows.length > 1;

  function narrow(to: AttendanceFilter) {
    setFilter(to);
    setHeld(new Set());
  }

  // A saved change can take its row elsewhere: down to the late cancels, or into
  // the closed Cancelled list. Keyboard focus that went with it comes back.
  const section = useRef<HTMLElement>(null);
  const savedId = useRef<string | null>(null);
  useEffect(() => {
    const id = savedId.current;
    savedId.current = null;
    if (!id || (document.activeElement && document.activeElement !== document.body)) return;
    const row = section.current?.querySelector(`[data-booking-id="${id}"]`);
    const control = row?.querySelector<HTMLElement>("[role=combobox]");
    const list = section.current?.querySelector<HTMLElement>("summary");
    (control?.checkVisibility?.() ? control : list)?.focus({ preventScroll: true });
  }, [table]);

  async function save({ row, choice }: PendingChange) {
    if (!api || savingId) return;
    setSavingId(row.booking_id);
    setError(null);
    try {
      const res = await changeStatus(api, role, row, choice.to);
      savedId.current = row.booking_id;
      setPending(null);
      const stays = filter !== "all" && res.status !== filter && res.status !== "cancelled";
      setAnnounced(
        `${row.name} is now ${STATUS_LABEL[res.status]}.${stays ? ` Still listed until you choose ${STATUS_LABEL[filter]} again.` : ""}`,
      );
      onChanged(res.attendance);
    } catch (e) {
      const inDialog = choice.confirm;
      setError({ text: inDialog ? changeRefusal(e) : `${row.name}: ${changeRefusal(e)}`, inDialog });
      onRefused();
    } finally {
      setSavingId(null);
    }
  }

  function choose(row: AttendanceRow, choice: StatusChoice) {
    setError(null);
    if (choice.confirm) setPending({ row, choice });
    else void save({ row, choice });
  }

  const cells = (row: AttendanceRow, number?: number) => ({
    role,
    row,
    number,
    unit,
    startsAt: session.starts_at,
    profileInNewTab,
    busy: savingId === row.booking_id,
    locked: savingId !== null,
    onChoose: (choice: StatusChoice) => choose(row, choice),
    onHistory: () => setHistoryOf(row),
  });
  // The server's word for it, on the rows it holds back.
  const notOpen = table.rows.flatMap((r) => r.blocked).find((b) => b.reason === "attendance_not_open");
  const term = query.trim();
  const searches = isClass && table.rows.length > 0;

  return (
    <section
      ref={section}
      className="@container min-w-0 rounded-xl border border-border bg-card shadow-soft"
      aria-label={`Attendance for ${session.name}`}
      data-testid="attendance-table"
    >
      {/* One wrapping row: Add member's search and what it says each take a whole line of it. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5 px-3.5 py-3 empty:hidden">
        {heading && <Heading session={session} />}
        {searches && (
          <Input
            type="search"
            aria-label={`Search ${session.name}`}
            placeholder="Name or booking code"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className={cn(
              "h-[44px] min-w-0 flex-1 @[600px]:w-[220px] @[600px]:flex-none lg:h-10",
              !heading && "@[600px]:mr-auto",
            )}
          />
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
              narrow("all");
              onAdded();
            }}
          />
        )}
      </div>

      {table.rows.length > 0 && (
        <div className="flex items-stretch border-b border-border">
          <div
            role="group"
            aria-label="Show"
            data-testid="attendance-totals"
            className="no-scrollbar flex min-w-0 flex-1 gap-[22px] overflow-x-auto px-3.5"
          >
            {filterTabs(table).map((t) => (
              <button
                key={t.value}
                type="button"
                aria-pressed={filter === t.value}
                data-filter={t.value}
                onClick={() => narrow(t.value)}
                className={cn(
                  "-mb-px flex min-h-[44px] shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-[14px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
                  filter === t.value
                    ? "border-accent font-semibold text-ink"
                    : "border-transparent text-muted hover:text-ink",
                )}
              >
                {t.label} <span className="font-semibold tabular-nums text-ink">{t.count}</span>
              </button>
            ))}
          </div>
          {/* The headings sort where there are headings for both orders; a narrower table asks here. */}
          {sortable && (
            <SelectMenu
              ariaLabel={`Sort by ${SORT_LABEL[sort]}`}
              value={sort}
              onChange={(v) => setSort(v as AttendanceSort)}
              options={(["name", "attended"] as const).map((v) => ({ value: v, label: SORT_LABEL[v] }))}
              search={false}
              className={cn("w-auto shrink-0", NOT_WIDE[role])}
              triggerClassName="min-h-[44px] gap-1 rounded-none border-0 border-l bg-transparent px-2.5 text-[13px] focus-visible:ring-inset"
              triggerContent={
                <span className="flex items-center gap-1.5 whitespace-nowrap text-ink">
                  <ArrowUpDown aria-hidden className="h-4 w-4 text-muted" />
                  <span className="hidden @[600px]:inline">{SORT_LABEL[sort]}</span>
                </span>
              }
            />
          )}
        </div>
      )}

      {notOpen && (
        <p className="px-3.5 pt-2.5 text-sm text-muted">Attendance {blockedDetail(notOpen, timezone).toLowerCase()}.</p>
      )}
      {error && !error.inDialog && (
        <p
          role="alert"
          data-testid="attendance-error"
          className="mx-3.5 mt-2.5 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error"
        >
          {error.text}
        </p>
      )}

      {shown.length === 0 ? (
        <div className={cn("px-3.5 py-10 text-center text-sm text-muted", table.rows.length === 0 && "border-t border-border")}>
          {term ? (
            <>
              <p>
                No one{filter === "all" ? " here" : ` under ${STATUS_LABEL[filter]}`} matches “{term}”.
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-2 min-h-[44px] text-accent lg:min-h-0"
                onClick={() => {
                  setQuery("");
                  narrow("all");
                  section.current?.querySelector<HTMLElement>("input[type=search]")?.focus();
                }}
              >
                Show everyone
              </Button>
            </>
          ) : filter !== "all" && table.rows.length > 0 ? (
            `No one is under ${STATUS_LABEL[filter]}.`
          ) : session.cancelled ? (
            `This ${isClass ? "class" : "session"} was cancelled.`
          ) : (
            "No one is booked yet."
          )}
        </div>
      ) : (
        // Rows of a grid are not rows of a table to a screen reader, so each part says what it is.
        <table role="table" aria-label={`Members booked on ${session.name}`} className="block text-[13px] text-ink">
          <thead role="rowgroup" className={cn(FROM_600, "border-b border-border font-semibold text-muted")}>
            <tr role="row" className={cn(ROW, COLUMNS[role], "min-h-[38px] py-1")}>
              <Head>#</Head>
              <Head sorted={sortable ? sort === "name" : undefined} onSort={() => setSort("name")}>
                Client name
              </Head>
              <Head className={FROM_900}>Booking code</Head>
              <Head className="text-right">Visits</Head>
              {role === "admin" && <Head className="text-center">Email</Head>}
              {role === "admin" && <Head>Phone</Head>}
              <Head>Payment type</Head>
              <Head className={FROM_900}>Expiration date</Head>
              <Head className={FROM_900}>Remaining</Head>
              <Head>Status</Head>
              <Head className={cn(WIDE[role], "pl-1")}>Method</Head>
              <Head
                className={WIDE[role]}
                sorted={sortable ? sort === "attended" : undefined}
                sortName="Updated by, sort in attended order"
                onSort={() => setSort("attended")}
              >
                Updated by
              </Head>
            </tr>
          </thead>
          <tbody role="rowgroup" className="block">
            {shown.map((row, i) => (
              <Row key={row.booking_id} {...cells(row, i + 1)} />
            ))}
          </tbody>
        </table>
      )}

      {moved > 0 && (
        // Under the rows, so its coming never moves the one being worked on.
        <p className="flex flex-wrap items-center gap-x-2 border-t border-border/70 px-3.5 text-sm text-muted" data-testid="attendance-moved">
          {moved} {moved === 1 ? "row" : "rows"} changed and still listed here.
          <button
            type="button"
            className="min-h-[44px] rounded-sm px-1 font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent lg:min-h-9"
            onClick={() => {
              narrow(filter);
              section.current?.querySelector<HTMLElement>("[data-filter][aria-pressed=true]")?.focus();
            }}
          >
            Hide
          </button>
        </p>
      )}
      {table.cancelled.length > 0 && (
        <Cancelled rows={table.cancelled} open={session.cancelled && table.rows.length === 0} cells={cells} />
      )}
      {children}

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
      <p role="status" className="sr-only">
        {announced}
      </p>
    </section>
  );
}

/** Which session the table is of, when, whose and where. */
function Heading({ session: s }: { session: AttendanceSession }) {
  const timezone = useStudioZone();
  const facts = [`${formatTime(timezone, s.starts_at)} to ${formatTime(timezone, s.ends_at)}`, s.instructor, s.place];
  return (
    <div className="flex min-w-0 flex-1 basis-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 @max-[600px]:basis-full">
      <h2 className="break-words text-[16px] font-semibold tracking-normal text-ink">{s.name}</h2>
      <p className="text-[14px] text-muted">{facts.filter(Boolean).join(", ")}</p>
    </div>
  );
}

function Head({
  className,
  children,
  sorted,
  sortName,
  onSort,
}: {
  className?: string;
  children: ReactNode;
  /** Whether the rows are in this column's order. Left out, the column does not sort. */
  sorted?: boolean;
  /** What the button does, where the heading's own words do not say. */
  sortName?: string;
  onSort?: () => void;
}) {
  return (
    <th
      role="columnheader"
      scope="col"
      aria-sort={sorted === undefined ? undefined : sorted ? "ascending" : "none"}
      className={cn("text-left font-semibold leading-tight", className)}
    >
      {sorted === undefined ? (
        children
      ) : (
        <button
          type="button"
          aria-label={sortName}
          onClick={onSort}
          className="-mx-1 inline-flex min-h-[30px] items-center gap-1 whitespace-nowrap rounded-sm px-1 text-ink hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {children}
          {sorted ? (
            <ArrowUp aria-hidden className="h-3.5 w-3.5" />
          ) : (
            <ArrowUpDown aria-hidden className="h-3.5 w-3.5 text-muted" />
          )}
        </button>
      )}
    </th>
  );
}

function Cell({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <td role="cell" className={cn("min-w-0", className)}>
      {children}
    </td>
  );
}

interface RowProps {
  role: StaffRole;
  row: AttendanceRow;
  number?: number;
  unit: Unit;
  startsAt: string;
  profileInNewTab: boolean;
  busy: boolean;
  locked: boolean;
  onChoose: (choice: StatusChoice) => void;
  onHistory: () => void;
}

function Row({ role, row, number, unit, startsAt, profileInNewTab, busy, locked, onChoose, onHistory }: RowProps) {
  const timezone = useStudioZone();
  const expiry = expirationDate(timezone, row.package);
  const admin = role === "admin";
  const phone = row.contact?.phone;
  const email = row.contact?.email;
  const more: MenuAction[] = [
    ...(phone ? [{ key: "call", label: `Call ${phone}`, href: telHref(phone) }] : []),
    ...(email ? [{ key: "email", label: "Email", href: `mailto:${email}` }] : []),
    { key: "history", label: "History", onSelect: onHistory },
  ];
  return (
    <tr
      role="row"
      data-testid="attendance-row"
      data-booking-id={row.booking_id}
      data-booking-code={row.code}
      data-status={row.status}
      className={cn(
        ROW,
        COLUMNS[role],
        "border-b border-border/70 py-2.5 last:border-b-0 @max-[600px]:grid-rows-[auto_auto_1fr] @max-[600px]:pr-1@[600px]:min-h-[46px] @[600px]:py-1 @[600px]:hover:bg-paper/60",
      )}
    >
      <Cell className={cn(FROM_600, "tabular-nums text-muted")}>{number}</Cell>
      <Cell className="@max-[600px]:col-start-1 @max-[600px]:row-start-1 @max-[600px]:self-end">
        <ClientName row={row} role={role} newTab={profileInNewTab} />
        <div className="hidden text-sm tabular-nums text-muted @[600px]:block @[900px]:hidden">{row.code}</div>
      </Cell>
      <Cell className="whitespace-nowrap tabular-nums @max-[600px]:col-start-1 @max-[600px]:row-start-3 @max-[600px]:self-start @max-[600px]:text-muted @[600px]:hidden @[900px]:block">
        {row.code}
      </Cell>
      <Cell className={cn(FROM_600, "text-right tabular-nums")}>{row.visits}</Cell>
      {admin && (
        <Cell className={cn(FROM_600, "text-center")}>
          {email ? (
            <a href={`mailto:${email}`} aria-label={`Email ${row.name}`} title={email} className={cn(CONTACT, "w-[34px] justify-center hover:bg-warm pointer-coarse:w-full")}>
              <Mail aria-hidden className="h-[18px] w-[18px]" />
            </a>
          ) : (
            NONE
          )}
        </Cell>
      )}
      {admin && (
        <Cell className={cn(FROM_600, "tabular-nums")}>
          {phone ? (
            <CutText
              text={phone}
              wrap={(line) => (
                <a href={telHref(phone)} aria-label={`Call ${row.name}, ${phone}`} className={cn(CONTACT, "max-w-full")}>
                  {line}
                </a>
              )}
            />
          ) : (
            NONE
          )}
        </Cell>
      )}
      <Cell className="@max-[600px]:col-start-1 @max-[600px]:row-start-2">
        <PaymentType row={row} />
      </Cell>
      <Cell className={cn(FROM_900, "whitespace-nowrap tabular-nums", expiry.warn && "font-semibold text-error")}>{expiry.text}</Cell>
      <Cell className={cn(FROM_900, "tabular-nums")}>{remainingText(row.package)}</Cell>
      <Cell className="@max-[600px]:col-start-2 @max-[600px]:row-span-3 @max-[600px]:row-start-1">
        <StatusMenu row={row} unit={unit} busy={busy} locked={locked} onChoose={onChoose} />
        <div className={cn("mt-0.5 text-sm text-muted", NOT_WIDE[role])}>
          {row.change?.method && <div>{methodLabel(row.change.method)}</div>}
          {/* On a phone the history is in the menu beside it. */}
          {row.change && (
            <div className="break-words @[600px]:hidden">{updatedByText(timezone, row.change, startsAt).replace(NONE, "")}</div>
          )}
          <div className={FROM_600}>
            <UpdatedBy row={row} startsAt={startsAt} onOpen={onHistory} compact />
          </div>
        </div>
      </Cell>
      <Cell className={cn(WIDE[role], "whitespace-nowrap pl-1")}>{methodLabel(row.change?.method)}</Cell>
      <Cell className={WIDE[role]}>
        <UpdatedBy row={row} startsAt={startsAt} onOpen={onHistory} />
      </Cell>
      <Cell className="@max-[600px]:col-start-3 @max-[600px]:row-span-3 @max-[600px]:row-start-1 @[600px]:hidden">
        <ActionsMenu
          label={`More for ${row.name}`}
          actions={more}
          triggerClassName="h-[44px] w-[44px] text-ink"
        />
      </Cell>
    </tr>
  );
}

const CONTACT =
  "inline-flex min-h-[34px] items-center rounded-md text-ink hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:min-h-tap";

const NAME_LINK =
  "tap-area inline-block max-w-full rounded-sm align-middle font-semibold text-accent underline-offset-[3px] hover:text-accent-deep hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** One line in the table. A phone has the height for the whole of it. */
const ONE_LINE = "@max-[600px]:whitespace-normal @max-[600px]:break-words";

/** An Admin opens their profile; an Instructor has none to open. */
function ClientName({ row, role, newTab }: { row: AttendanceRow; role: StaffRole; newTab: boolean }) {
  const href = `/admin/customers/${row.client_id}`;
  return (
    <CutText
      text={row.name}
      className={cn(ONE_LINE, "text-[14px] @max-[600px]:text-[15px]", role !== "admin" && "font-semibold")}
      wrap={
        role !== "admin"
          ? undefined
          : (line) =>
              newTab ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${row.name}, opens their profile in a new tab`}
                  data-testid="check-in-member-link"
                  className={NAME_LINK}
                >
                  {line}
                </a>
              ) : (
                <Link href={href} className={NAME_LINK}>
                  {line}
                </Link>
              )
      }
    />
  );
}

/** What paid, and, where the table is narrow, what is left on it and when it ends. */
function PaymentType({ row }: { row: AttendanceRow }) {
  const timezone = useStudioZone();
  const line = leftAndExpiry(timezone, row.package);
  return (
    <>
      <CutText text={paymentType(row.source, row.package, row.covered_by)} className={cn(ONE_LINE, "@max-[600px]:text-muted")} />
      {line && (
        <div className="text-sm text-muted @[900px]:hidden">
          {line.left && `${line.left}, `}
          <span className={cn("whitespace-nowrap", line.expiry.warn && "font-semibold text-error")}>{line.expiry.text}</span>
        </div>
      )}
    </>
  );
}

/**
 * Who last changed the status and when. It opens the booking's history, so a
 * row nobody has marked opens it too.
 */
function UpdatedBy({
  row,
  startsAt,
  onOpen,
  compact = false,
}: {
  row: AttendanceRow;
  startsAt: string;
  onOpen: () => void;
  /** Under Status, where a dash alone would say nothing. */
  compact?: boolean;
}) {
  const timezone = useStudioZone();
  const { who, when } = updatedByParts(timezone, row.change, startsAt);
  const text = updatedByText(timezone, row.change, startsAt);
  const nothing = text === NONE;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="booking-history-open"
      aria-label={nothing ? `History for ${row.name}` : `${text}, history for ${row.name}`}
      title={nothing ? "Booking history" : text}
      className={cn(
        // As wide as its cell and the padding that hangs to the left of it.
        "-ml-1 flex min-h-[28px] max-w-[calc(100%+0.25rem)] items-center rounded-sm px-1 text-left hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        nothing && !compact && "min-w-[44px] text-muted",
      )}
    >
      {nothing ? (
        <span className={cn(compact && "underline underline-offset-[3px]")}>{compact ? "History" : NONE}</span>
      ) : (
        // A long name is cut short before the time is.
        <span className="flex min-w-0 underline decoration-muted/60 underline-offset-[3px]">
          {who && <span className="truncate">{when ? `${who},` : who}</span>}
          {when && <span className="shrink-0 whitespace-pre">{who ? ` ${when}` : when}</span>}
        </span>
      )}
    </button>
  );
}

/**
 * The bookings cancelled off the session, closed under the table: who, when and
 * by whom, and where the credit went. An older late cancel of a member who has
 * another row is here too, its credit still theirs to be returned.
 */
function Cancelled({
  rows,
  open,
  cells,
}: {
  rows: AttendanceRow[];
  open: boolean;
  cells: (row: AttendanceRow) => RowProps;
}) {
  return (
    <details open={open} className="group border-t border-border" data-testid="attendance-cancelled">
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-1.5 px-3.5 text-[14px] font-semibold text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden />
        Cancelled ({rows.length})
      </summary>
      <ul className="border-t border-border/70 text-[13px]">
        {rows.map((row) => (
          <CancelledRow key={row.booking_id} {...cells(row)} />
        ))}
      </ul>
    </details>
  );
}

function CancelledRow({ role, row, unit, startsAt, profileInNewTab, busy, locked, onChoose, onHistory }: RowProps) {
  const c = row.cancellation;
  const changeable = row.choices.length + row.blocked.length > 0;
  return (
    <li
      data-testid="attendance-cancelled-row"
      data-booking-id={row.booking_id}
      data-status={row.status}
      className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-border/70 px-3.5 py-2.5 last:border-b-0"
    >
      <div className="min-w-0 flex-[1_1_180px]">
        <ClientName row={row} role={role} newTab={profileInNewTab} />
        <div className="text-sm tabular-nums text-muted">{row.code}</div>
      </div>
      <div className="min-w-0 flex-[2_1_240px] text-sm text-muted">
        {c?.outcome_line}
        {/* A whole class cancelled while they were there. */}
        {row.change?.from === "attended" && ". Was marked attended"}
      </div>
      <div className="max-w-full shrink-0 text-sm text-muted">
        <UpdatedBy row={row} startsAt={startsAt} onOpen={onHistory} compact />
      </div>
      {changeable && (
        <div className="w-[128px]">
          <StatusMenu row={row} unit={unit} busy={busy} locked={locked} onChoose={onChoose} />
        </div>
      )}
    </li>
  );
}
