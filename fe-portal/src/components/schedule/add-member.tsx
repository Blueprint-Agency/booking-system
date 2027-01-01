"use client";
// Add member: find a member and book them onto a class, from the class page's
// roster and the check-in desk's, in both portals. Offered whether the class is
// to come, running or over (`offersAddMember`, lib/class-seats).
//
// Used at the door on a phone: below `sm` every control is thumb-sized, every
// field is 16px (iOS zooms the page into a smaller one), and opening it brings
// it to the top of the screen so its results show above the keyboard.

import { useEffect, useRef, useState } from "react";
import { Loader2, Plus, Search, X } from "lucide-react";
import { Button, Input, LoadFailure } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { answeredElsewhere } from "@/lib/failed-read";
import { useWorkspace } from "@/lib/workspace-context";
import {
  addedMemberLine,
  memberPackagesForClass,
  memberSearchNotice,
  packagePick,
  searchMembers,
  staffBookClass,
  type MemberMatch,
  type PackagePick,
  type StaffRole,
} from "@/lib/class-seats";
import {
  staffBookingPrompt,
  staffJoinRefusal,
  staffJoinWaitlist,
  type StaffBookingPrompt,
} from "@/lib/class-waitlist";

/** Thumb-sized on a phone. In px: the portal's rem is 14.4px, so `h-11` falls short of 44. */
const TAP = "max-sm:h-[44px]";

const hasStarted = (startsAt: string) => Date.now() >= new Date(startsAt).getTime();

/**
 * Which of the member's packages pays, when more than one can. The
 * Default payer comes chosen; Ineligible packages are listed greyed with their
 * reason so staff can tell the member why.
 */
function PackageChoice({
  pick,
  chosen,
  busy,
  onChange,
  onBook,
  onCancel,
}: {
  pick: PackagePick;
  chosen: string;
  busy: boolean;
  onChange: (id: string) => void;
  onBook: () => void;
  onCancel: () => void;
}) {
  const note = pick.options.find((o) => o.id === chosen)?.note;
  return (
    <div className="mt-2 space-y-1.5 rounded-md border border-border bg-card p-2.5">
      <label htmlFor="roster-package" className="text-xs font-medium text-muted">
        Pay with
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <select
          id="roster-package"
          value={chosen}
          disabled={busy}
          onChange={(e) => onChange(e.target.value)}
          className="w-full min-w-0 rounded-md border border-border bg-card px-3 py-2 text-sm disabled:opacity-60 max-sm:h-[44px] sm:h-8 sm:w-auto sm:flex-1 sm:py-1"
        >
          {pick.options.map((o) => (
            <option key={o.id} value={o.id} disabled={o.disabled}>
              {o.disabled ? `${o.label} — ${o.note}` : o.label}
            </option>
          ))}
        </select>
        <Button type="button" size="sm" className={`${TAP} max-sm:flex-1`} disabled={busy} onClick={onBook}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Book"}
        </Button>
        <Button type="button" variant="ghost" size="sm" className={TAP} disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {note && <p className="text-xs text-muted">{note}</p>}
    </div>
  );
}

/**
 * Find a member and book them on. Staff take a free online seat, else a buffer
 * seat, and the confirmation names which; when there is neither
 * the refusal becomes a question — "Overbook, or add to the waitlist?" for an
 * admin, "Add to the waitlist?" for an instructor, without the waitlist when
 * the class's line is closed, as it is once the class has started.
 */
export function AddMember({
  role,
  classId,
  startsAt,
  onOpen,
  onBooked,
}: {
  role: StaffRole;
  classId: string;
  /** Once past, a refusal is worded for a class that has started. */
  startsAt: string;
  /** Staff began adding someone. */
  onOpen?: () => void;
  /** Someone was booked, or put in the line: read the roster again. */
  onBooked: () => void;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [matches, setMatches] = useState<MemberMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  // Bumped by Try again, to search the same term once more.
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  /**
   * The member a refusal is about, what it said, and the package staff picked —
   * kept so Overbook books with the same one.
   */
  const [refusal, setRefusal] = useState<{
    member: MemberMatch;
    refusal: StaffBookingPrompt;
    packageId: string | null;
  } | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  /** A member with more than one package that can pay, while staff choose which. */
  const [choosing, setChoosing] = useState<{ member: MemberMatch; pick: PackagePick; chosen: string } | null>(null);

  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open || !window.matchMedia("(max-width: 639px)").matches) return;
    // At once, not smoothly: the keyboard is opening over it.
    panel.current?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [open]);

  useEffect(() => {
    if (!api || !open) return;
    const term = q.trim();
    if (term.length < 2) return;
    let live = true;
    const t = setTimeout(async () => {
      setSearching(true);
      setSearchFailed(false);
      try {
        const rows = await searchMembers(api, role, term);
        if (live) setMatches(rows);
      } catch (e) {
        if (live) {
          setMatches([]);
          setSearchFailed(!answeredElsewhere(e));
        }
      } finally {
        if (live) setSearching(false);
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [api, open, q, role, searchAttempt]);

  function close() {
    setOpen(false);
    setQ("");
    setSearchFailed(false);
    setMatches([]);
    setRefusal(null);
    setChoosing(null);
  }

  /** What to tell staff about a refused booking, as the class stands now. */
  const promptFor = (e: unknown) => staffBookingPrompt(e, role, timezone, { started: hasStarted(startsAt) });

  /**
   * Add: read the member's packages first. With more than one that can pay,
   * staff choose which (as the member would); otherwise book straight away.
   */
  async function add(member: MemberMatch) {
    if (!api || busyId) return;
    setBusyId(member.id);
    setRefusal(null);
    setAdded(null);
    setChoosing(null);
    let pick: PackagePick | null;
    try {
      pick = packagePick(await memberPackagesForClass(api, role, classId, member.id), timezone);
    } catch (e) {
      setRefusal({ member, refusal: promptFor(e), packageId: null });
      setBusyId(null);
      return;
    }
    setBusyId(null);
    if (pick) setChoosing({ member, pick, chosen: pick.defaultId });
    else await book(member);
  }

  async function book(member: MemberMatch, overbook = false, packageId: string | null = null) {
    if (!api || busyId) return;
    setBusyId(member.id);
    setRefusal(null);
    setAdded(null);
    // The pick travels with a refusal from here, so Overbook charges what was
    // chosen; a select left open beside the prompt could say otherwise.
    setChoosing(null);
    try {
      const res = await staffBookClass(api, timezone, role, classId, member.id, overbook, packageId);
      setAdded(addedMemberLine(member.name, res.seat));
      close();
      onBooked();
    } catch (e) {
      setRefusal({ member, refusal: promptFor(e), packageId });
    } finally {
      setBusyId(null);
    }
  }

  async function waitlist(member: MemberMatch) {
    if (!api || busyId) return;
    setBusyId(member.id);
    setRefusal(null);
    setAdded(null);
    try {
      const res = await staffJoinWaitlist(api, timezone, role, classId, member.id);
      setAdded(`${member.name} is #${res.position} on the waitlist.`);
      close();
      onBooked();
    } catch (e) {
      setRefusal({ member, refusal: { kind: "error", message: staffJoinRefusal(e, timezone) }, packageId: null });
    } finally {
      setBusyId(null);
    }
  }

  // A term too short to search shows nothing, whatever the last search found.
  const searchable = q.trim().length >= 2;
  const shown = searchable ? matches : [];
  const notice = memberSearchNotice({ searchable, searching, failed: searchFailed, shown: shown.length });

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className={`${TAP} max-sm:w-full`}
          onClick={() => {
            setOpen(true);
            onOpen?.();
          }}
        >
          <Plus className="h-4 w-4" /> Add member
        </Button>
        <span role="status" className="min-w-0 break-words text-xs text-sage empty:hidden">
          {added}
        </span>
      </div>
    );
  }

  return (
    // The scroll margin clears the sticky top bar. On a phone the panel fills
    // the screen below it, so even a short page can scroll it to the top.
    <div
      ref={panel}
      className="scroll-mt-16 rounded-lg border border-border bg-paper p-3 max-sm:min-h-[calc(100svh-4.5rem)]"
    >
      <div className="flex items-center gap-2">
        <Search className="h-4 w-4 shrink-0 text-muted max-sm:hidden" />
        <Input
          autoFocus
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            // A new term starts clean: the last term's failure or rows are not this term's.
            setSearchFailed(false);
            setMatches([]);
            setChoosing(null);
          }}
          className="min-w-0 max-sm:h-[44px]"
          autoComplete="off"
          autoCorrect="off"
          enterKeyHint="search"
          placeholder="Search members by name, email or phone"
          aria-label="Search members"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="max-sm:h-[44px] max-sm:w-[44px] sm:h-10 sm:w-10"
          onClick={close}
          aria-label="Close"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      {refusal && refusal.refusal.kind === "full" && (
        <div
          role="alertdialog"
          aria-label="No seats left"
          className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-ink"
        >
          <span className="w-full sm:w-auto sm:flex-1">{refusal.refusal.message}</span>
          {refusal.refusal.canOverbook || refusal.refusal.canWaitlist ? (
            <>
              {refusal.refusal.canOverbook && (
                <Button
                  type="button"
                  size="sm"
                  className={TAP}
                  disabled={busyId !== null}
                  onClick={() => book(refusal.member, true, refusal.packageId)}
                >
                  Overbook
                </Button>
              )}
              {refusal.refusal.canWaitlist && (
                <Button
                  type="button"
                  size="sm"
                  className={TAP}
                  variant={refusal.refusal.canOverbook ? "secondary" : "primary"}
                  disabled={busyId !== null}
                  onClick={() => waitlist(refusal.member)}
                >
                  Add to waitlist
                </Button>
              )}
              {busyId === refusal.member.id && <Loader2 className="h-4 w-4 animate-spin" />}
              <Button type="button" variant="ghost" size="sm" className={TAP} onClick={() => setRefusal(null)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button type="button" variant="ghost" size="sm" className={TAP} onClick={() => setRefusal(null)}>
              OK
            </Button>
          )}
        </div>
      )}
      {refusal && refusal.refusal.kind === "error" && (
        <p
          role="alert"
          className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error"
        >
          {refusal.refusal.message}
        </p>
      )}

      <ul className="mt-2 divide-y divide-border">
        {notice === "searching" && <li className="py-2 text-xs text-muted">Searching…</li>}
        {notice === "none" && <li className="py-2 text-xs text-muted">No members match.</li>}
        {notice === "failed" && (
          <li className="py-2">
            <LoadFailure
              variant="inline"
              what="the member search"
              sentence="Couldn't search members."
              onRetry={() => setSearchAttempt((n) => n + 1)}
            />
          </li>
        )}
        {shown.map((m) => (
          <li key={m.id} className="py-2 text-sm">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-ink">{m.name}</div>
                <div className="truncate text-xs text-muted">{m.email}</div>
              </div>
              {choosing?.member.id !== m.id && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className={`${TAP} max-sm:px-5`}
                  disabled={busyId !== null}
                  onClick={() => add(m)}
                >
                  {busyId === m.id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}
                </Button>
              )}
            </div>
            {choosing?.member.id === m.id && (
              <PackageChoice
                pick={choosing.pick}
                chosen={choosing.chosen}
                busy={busyId === m.id}
                onChange={(chosen) => setChoosing({ ...choosing, chosen })}
                onBook={() => book(m, false, choosing.chosen)}
                onCancel={() => setChoosing(null)}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
