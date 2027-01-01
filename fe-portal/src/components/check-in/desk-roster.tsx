"use client";
// The picked session's roster on the check-in desk: its header, the search,
// filter and Add member line, the members (roster-row.tsx) and, under them, who
// is waiting for a seat.
//
// Sized by its own width (an `@container`): beside the class list on a tablet
// it is as narrow as a phone.

import { useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { Badge, Button, Input } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { useStudioZone } from "@/components/brand/brand-provider";
import { RosterRow } from "@/components/check-in/roster-row";
import { AddMember } from "@/components/schedule/add-member";
import { offersNoShow } from "@/lib/attendance";
import {
  emptyRosterLine,
  rosterCounts,
  rosterFilterMatches,
  rosterRowMatches,
  type CheckInAudience,
  type CheckInRosterRow,
  type CheckInSession,
  type RosterFilter,
  type SessionPhase,
} from "@/lib/check-in";
import { offersAddMember } from "@/lib/class-seats";
import { formatTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

const PHASE_TEXT: Record<SessionPhase, { label: string; className: string }> = {
  not_open: { label: "Attendance not open yet", className: "" },
  open: { label: "Attendance open", className: "font-semibold text-accent" },
  ongoing: { label: "Ongoing", className: "font-semibold text-warning-ink" },
  ended: { label: "Ended", className: "" },
};

export function DeskRoster({
  audience,
  session,
  phase,
  busyBookingId,
  error,
  now,
  onMark,
  onNoShow,
  onAdding,
  onAdded,
}: {
  audience: CheckInAudience;
  session: CheckInSession;
  phase: SessionPhase;
  busyBookingId: string | null;
  error: string | null;
  now: Date;
  onMark: (row: CheckInRosterRow, attended: boolean) => void;
  onNoShow: (row: CheckInRosterRow) => void;
  /** Staff began adding a member to this class. */
  onAdding: () => void;
  /** A member was added: read the day again, so they are here to mark. */
  onAdded: () => void;
}) {
  const timezone = useStudioZone();
  const { may } = useWorkspace();
  // The desk lists no cancelled session.
  const canAdd = offersAddMember({ kind: session.kind, cancelled: false, managesRosters: may("manage_rosters") });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<RosterFilter>("all");
  /**
   * Rows marked here, which stay listed until the filter is picked again though
   * they no longer match it: a row that left as it was tapped would put the
   * next member's button under the finger, and its own undo out of reach.
   */
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());

  const rows = [...session.roster].sort((a, b) => a.name.localeCompare(b.name));
  const counts = rosterCounts(rows);
  const shown = rows.filter(
    (r) => (rosterFilterMatches(r, filter) || held.has(r.booking_id)) && rosterRowMatches(r, query),
  );

  function pickFilter(next: RosterFilter) {
    setFilter(next);
    setHeld(new Set());
  }
  const hold = (row: CheckInRosterRow) => setHeld((prev) => new Set(prev).add(row.booking_id));

  const isClass = session.kind === "class";
  // One or two people on a private session: nothing to search or narrow.
  const searchable = isClass && rows.length > 0;
  const notOpen = phase === "not_open";
  const started = phase === "ongoing" || phase === "ended";
  const where = [session.room?.name, session.location?.name].filter(Boolean).join(", ");
  // The admin desk opens a member's profile in a new tab, so the desk keeps its place.
  const profileHref = audience === "admin" ? (clientId: string) => `/admin/customers/${clientId}` : null;

  return (
    <section
      className="@container min-w-0 rounded-xl border border-border bg-card shadow-soft"
      aria-label={`Roster for ${session.name}`}
      data-testid="check-in-roster"
    >
      <header className="flex items-end justify-between gap-4 px-4 pb-3 pt-4 @[560px]:px-5">
        <div className="min-w-0">
          <h3 className="break-words text-[20px] font-bold text-ink">{session.name}</h3>
          <p className="mt-0.5 text-sm text-muted">
            {!isClass && "Private session · "}
            {formatTime(timezone, session.starts_at)} to {formatTime(timezone, session.ends_at)}
            {session.instructor ? ` · ${session.instructor.name}` : ""}
            {where ? ` · ${where}` : ""}
            {" · "}
            <span className={PHASE_TEXT[phase].className}>{PHASE_TEXT[phase].label}</span>
          </p>
        </div>
        {rows.length > 0 && <Progress attended={counts.in} total={rows.length} large className="@[560px]:w-48" />}
      </header>

      {(searchable || canAdd) && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3 @[560px]:px-5">
          {searchable && (
            <SearchAndFilter
              label={`Find someone in ${session.name}`}
              query={query}
              onQuery={setQuery}
              filter={filter}
              counts={counts}
              onFilter={pickFilter}
            />
          )}
          {canAdd && (
            <AddMember
              role={audience}
              classId={session.id}
              startsAt={session.starts_at}
              iconOnly={searchable}
              onOpen={onAdding}
              onBooked={() => {
                // A search left typed, or the Attended filter, could hide the row just added.
                setQuery("");
                if (filter === "in") pickFilter("all");
                onAdded();
              }}
            />
          )}
        </div>
      )}

      {notOpen && (
        <p className="mx-4 mb-3 rounded-md bg-paper px-3 py-2 text-xs text-muted @[560px]:mx-5">
          Attendance opens at {formatTime(timezone, session.check_in_opens_at)}.
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="check-in-roster-error"
          className="mx-4 mb-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error @[560px]:mx-5"
        >
          {error}
        </p>
      )}

      {shown.length === 0 ? (
        <p className="border-t border-border px-5 py-10 text-center text-sm text-muted">
          {rows.length === 0 ? "No one is booked into this session." : emptyRosterLine(filter, query)}
        </p>
      ) : (
        <ul className="divide-y divide-warm border-t border-border last:[&>li:last-child]:rounded-b-xl">
          {shown.map((r) => (
            <RosterRow
              key={r.booking_id}
              row={r}
              href={profileHref?.(r.client_id) ?? null}
              busy={busyBookingId === r.booking_id}
              locked={busyBookingId !== null}
              notOpen={notOpen}
              started={started}
              onMark={(row, attended) => {
                hold(row);
                onMark(row, attended);
              }}
              onNoShow={offersNoShow(r, session.starts_at, now) ? onNoShow : undefined}
            />
          ))}
        </ul>
      )}
      <WaitingLine audience={audience} session={session} profileHref={profileHref} />
    </section>
  );
}

/** How many have attended. `large` is the roster's own, where a narrow one drops the bar. */
export function Progress({
  attended,
  total,
  large = false,
  className,
}: {
  attended: number;
  total: number;
  large?: boolean;
  className?: string;
}) {
  const pct = total === 0 ? 0 : Math.round((attended / total) * 100);
  return (
    <div className={cn(large && "shrink-0", className)}>
      <div className={cn("whitespace-nowrap text-muted", large ? "text-sm" : "mb-1 text-xs")}>
        <span className={cn("tabular-nums text-ink", large ? "text-[20px] font-bold leading-none" : "font-semibold")}>
          {attended}
        </span>{" "}
        of <span className="tabular-nums">{total}</span> attended
      </div>
      <div
        className={cn("overflow-hidden rounded-full bg-warm", large ? "mt-1.5 hidden h-2 @[560px]:block" : "h-1.5")}
        aria-hidden="true"
      >
        <div className="h-full rounded-full bg-sage transition-[width]" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

const FILTER_LABEL: Record<RosterFilter, string> = { all: "All", out: "Not attended", in: "Attended" };

/** The search box and the filter on one line; on a phone the box is behind a button. */
function SearchAndFilter({
  label,
  query,
  onQuery,
  filter,
  counts,
  onFilter,
}: {
  label: string;
  query: string;
  onQuery: (q: string) => void;
  filter: RosterFilter;
  counts: Record<RosterFilter, number>;
  onFilter: (f: RosterFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  return (
    <>
      <div
        className={cn(
          "relative min-w-[140px] basis-full @[560px]:flex-1 @[560px]:basis-0",
          !open && "hidden @[560px]:block",
        )}
      >
        <Search
          aria-hidden
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
        />
        <Input
          ref={box}
          type="search"
          aria-label={label}
          placeholder="Find by name or code"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          className="h-[44px] pl-9 lg:h-[40px]"
        />
      </div>
      <div role="group" aria-label="Show" className="flex flex-1 gap-0.5 rounded-lg bg-warm p-0.5 @[560px]:flex-none">
        {(["all", "out", "in"] as const).map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={filter === f}
            onClick={() => onFilter(f)}
            data-testid={`check-in-filter-${f}`}
            className={cn(
              // Count under the label on a narrower roster, and a size down on the
              // narrowest phones: otherwise the three leave no room on the line for
              // the search and Add member, each at least 44px under a thumb.
              // `flex-auto`, not equal thirds: that thumb floor replaces the
              // content-sized minimum, and "Not attended" would spill out of a third.
              "flex h-[44px] flex-auto flex-col items-center justify-center whitespace-nowrap rounded-[14px] px-1 text-xs font-semibold leading-tight tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent @[350px]:text-sm @[560px]:px-2 @[680px]:flex-row @[680px]:gap-1 @[680px]:px-3.5 lg:h-[36px]",
              filter === f ? "bg-card text-ink shadow-soft" : "text-muted hover:text-ink",
            )}
          >
            <span>{FILTER_LABEL[f]}</span> <span>{counts[f]}</span>
          </button>
        ))}
      </div>
      <Button
        type="button"
        variant="secondary"
        className="h-[44px] w-[44px] px-0 @[560px]:hidden"
        aria-label={open ? "Close search" : "Find by name or code"}
        aria-expanded={open}
        onClick={() => {
          // Closed, the box can't be seen to be narrowing the list.
          if (open) onQuery("");
          setOpen(!open);
          if (!open) window.requestAnimationFrame(() => box.current?.focus());
        }}
      >
        {open ? <X className="h-[18px] w-[18px]" /> : <Search className="h-[18px] w-[18px]" />}
      </Button>
    </>
  );
}

/**
 * Who is still waiting for a seat, in queue order, so the door can tell a
 * waitlisted member who turns up that they aren't booked yet. Giving them a
 * seat is the class page's Add to class, one tap away — offered only to staff
 * who may work the line (Manage rosters; an admin always may).
 */
function WaitingLine({
  audience,
  session,
  profileHref,
}: {
  audience: CheckInAudience;
  session: CheckInSession;
  profileHref: ((clientId: string) => string) | null;
}) {
  const { may } = useWorkspace();
  const line = session.waitlist ?? [];
  if (session.kind !== "class" || line.length === 0) return null;
  const classPage =
    audience === "admin"
      ? `/admin/schedule/class/${session.id}`
      : `/instructor/schedule/class/${session.id}`;
  return (
    <div
      className="rounded-b-xl border-t border-border bg-paper/60 px-4 py-2 @[560px]:px-5"
      aria-label={`Waitlist for ${session.name}`}
      role="region"
      data-testid="check-in-waitlist"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h4 className="text-sm font-semibold text-warning-ink">Waitlist · {line.length} not booked yet</h4>
        {may("manage_rosters") && (
          <Link
            href={classPage}
            className="inline-flex min-h-[44px] items-center text-sm font-medium text-accent hover:underline lg:min-h-8"
          >
            Add to class on the class page
          </Link>
        )}
      </div>
      <ol>
        {line.map((w) => {
          const href = profileHref?.(w.client_id);
          return (
            <li key={w.entry_id} className="flex min-h-[44px] items-center gap-3 text-sm lg:min-h-9">
              <span className="w-6 shrink-0 text-right text-xs font-semibold tabular-nums text-muted">
                #{w.position}
              </span>
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${w.name} — open profile in a new tab`}
                  data-testid="check-in-member-link"
                  className="flex min-h-[44px] min-w-0 items-center rounded-md text-ink hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent lg:min-h-9"
                >
                  <span className="truncate">{w.name}</span>
                </a>
              ) : (
                <span className="truncate text-ink">{w.name}</span>
              )}
              <Badge tone="warning" className="ml-auto">
                Waiting
              </Badge>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
