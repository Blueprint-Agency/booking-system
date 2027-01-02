"use client";
// A class's waitlist, as the client list's Waitlist filter shows it, in both
// portals (spec-waitlist.md §10): the line in order, whether each client's
// package could pay, and per row Add to class / Remove. The line is worked here
// even with the studio's waitlists switched off — the switch stops new joins,
// it never strands the members already in line (§8).

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Pager } from "@/components/attendance/pager";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Button, LoadFailure } from "@/components/ui";
import { pageOf } from "@/lib/attendance-table";
import type { StaffRole } from "@/lib/class-seats";
import {
  addToClassCost,
  addToClassRefusal,
  promoteWaitlistEntry,
  removeWaitlistEntry,
  waitlistCanPay,
  waitlistRowStatus,
  type AddToClassRefusal,
  type ClassWaitlist,
  type WaitlistRow,
} from "@/lib/class-waitlist";
import { formatDateTime } from "@/lib/formatters";
import { fetchClassDetail, fetchInstructorClass } from "@/lib/schedule";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

const hasStarted = (startsAt: string) => Date.now() >= new Date(startsAt).getTime();

export function WaitlistRows({
  role,
  classId,
  startsAt,
  read,
  waiting,
  canAct,
  query,
  onChanged,
}: {
  role: StaffRole;
  classId: string;
  /** The class's start: once it has passed the list says so, with its date. */
  startsAt: string;
  /** The line, where the page has it. The Attendance page reads only who waits, so there it is read here. */
  read?: ClassWaitlist;
  /** Who waits, as the page last read it: read again when that changes. */
  waiting: string;
  /** Rows are worked by staff who manage rosters, before or after the start. */
  canAct: boolean;
  query: string;
  /** The line or the list changed: read the class again. */
  onChanged: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [own, setOwn] = useState<ClassWaitlist | null>(null);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(0);
  // Another search starts from its first page.
  const [searched, setSearched] = useState(query);
  if (searched !== query) {
    setSearched(query);
    setPage(0);
  }
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      setOwn(await (role === "admin" ? fetchClassDetail : fetchInstructorClass)(api, classId));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [api, role, classId]);
  const given = read !== undefined;
  useEffect(() => {
    if (given) return;
    const first = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(first);
  }, [given, load, waiting]);

  const line = read ?? own;
  if (!line) {
    return failed ? (
      <LoadFailure what="the waitlist" onRetry={load} />
    ) : (
      <p role="status" className="flex items-center justify-center gap-2 py-9 text-sm text-muted">
        <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Loading the waitlist…
      </p>
    );
  }
  const found = line.waitlist.filter((w) => w.client.name.toLowerCase().includes(query.toLowerCase()));
  const shown = pageOf(found, page);
  const started = hasStarted(startsAt);
  return (
    <div ref={list} role="region" aria-label="Waitlist" className="scroll-mt-16">
      {!line.waitlist_enabled && found.length > 0 && (
        <p className="border-b border-border px-4 py-2.5 text-xs text-muted md:px-6">Waitlists are off, so no one new can join.</p>
      )}
      {started && canAct && found.length > 0 && (
        <p className="border-b border-border px-4 py-2.5 text-xs text-warning-ink md:px-6">
          This class started on {formatDateTime(timezone, startsAt)}. Add to class records that they came; they are not
          emailed.
        </p>
      )}
      {found.length === 0 ? (
        <p className="px-4 py-9 text-center text-sm text-muted">{query ? `No one matches “${query}”.` : "No one is waiting"}</p>
      ) : (
        <ol>
          {shown.items.map((w) => (
            <WaitlistEntry
              key={w.entry_id}
              role={role}
              classId={classId}
              row={w}
              canAct={canAct}
              started={started}
              onChanged={() => {
                if (!given) void load();
                onChanged();
              }}
            />
          ))}
        </ol>
      )}
      <Pager shown={shown} total={found.length} onPage={setPage} list={list} />
    </div>
  );
}

function WaitlistEntry({
  role,
  classId,
  row,
  canAct,
  started,
  onChanged,
}: {
  role: StaffRole;
  classId: string;
  row: WaitlistRow;
  canAct: boolean;
  started: boolean;
  onChanged: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [busy, setBusy] = useState<"add" | "remove" | null>(null);
  const [refusal, setRefusal] = useState<AddToClassRefusal | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const canPay = waitlistCanPay(row.payment_status) && !row.blocked;
  const cost = canAct ? addToClassCost(row) : null;
  const costId = `waitlist-cost-${row.entry_id}`;

  async function act(what: "add" | "remove", call: () => Promise<unknown>) {
    if (!api || busy) return;
    setBusy(what);
    setRefusal(null);
    try {
      await call();
      onChanged();
    } catch (e) {
      const said = addToClassRefusal(e, role, timezone, { started });
      // Only the wording is shared with Add to class; a failed Remove never asks to overbook.
      setRefusal(what === "add" ? said : { kind: "error", message: said.message });
      setConfirmRemove(false);
    } finally {
      setBusy(null);
    }
  }
  const add = (overbook = false) => act("add", () => promoteWaitlistEntry(api!, timezone, role, classId, row.entry_id, overbook));
  const remove = () => act("remove", () => removeWaitlistEntry(api!, role, classId, row.entry_id));

  return (
    <li className="border-b border-border/70 px-4 py-3 text-xs last:border-b-0 md:px-6 md:text-sm" data-testid="waitlist-row">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex gap-2 break-words text-sm font-semibold text-ink">
            <span className="tabular-nums text-muted">#{row.position}</span>
            {role === "admin" ? (
              <a
                href={`/admin/customers/${row.client.id}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${row.client.name}, opens their profile in a new tab`}
                className="tap-area min-w-0 hover:text-accent hover:underline"
              >
                {row.client.name}
              </a>
            ) : (
              <span className="min-w-0">{row.client.name}</span>
            )}
          </div>
          <div className="text-muted">Joined {formatDateTime(timezone, row.joined_at)}</div>
        </div>
        <div className="min-w-0 flex-1 basis-56">
          <div className={cn(canPay ? "text-ink" : "font-semibold text-warning-ink")}>{waitlistRowStatus(row)}</div>
          {cost && (
            <div id={costId} className="text-muted">
              {cost}
            </div>
          )}
        </div>
        {canAct && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {confirmRemove ? (
              <>
                <span className="text-sm text-muted">Remove from the waitlist?</span>
                <Button type="button" variant="secondary" size="sm" disabled={busy !== null} onClick={() => void remove()}>
                  {busy === "remove" && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
                  Remove
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
                  Keep
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void add()}
                  aria-describedby={cost ? costId : undefined}
                >
                  {busy === "add" && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
                  Add to class
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirmRemove(true)}>
                  Remove
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      {refusal?.kind === "full" && (
        <div
          role="alertdialog"
          aria-label="No seats left"
          className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-ink"
        >
          <span className="flex-1">{refusal.message}</span>
          <Button type="button" size="sm" disabled={busy !== null} onClick={() => void add(true)}>
            Overbook
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setRefusal(null)}>
            Cancel
          </Button>
        </div>
      )}
      {refusal?.kind === "error" && (
        <p role="alert" className="mt-2 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-sm text-error">
          {refusal.message}
        </p>
      )}
    </li>
  );
}
