"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { useCallback, useEffect, useState } from "react";
import { Save, Info, Loader2, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { Button, Input, Label, PageHeader } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDateTime } from "@/lib/formatters";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { ptBookingWindowProblem } from "@/lib/pt-requests";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";

interface PolicyState {
  /** Whether cancellations past the count keep their credit. */
  cancelCapEnabled: boolean;
  cancelCapCount: number;
  cancelCapCycleDays: number;
  classWindowHours: number;
  ptWindowHours: number;
  leaveCarryOverCapDays: number;
  studyLeaveCap: number;
  crossLocationRateSgd: number;
  /** Whether members may split a purchase across two cards. */
  partPaymentEnabled: boolean;
  /** How long before a session starts the door opens for check-in. */
  checkInOpensMinutesBefore: number;
  bookInAdvanceDays: number;
  /** The earliest a member may propose a private session, in days after today. */
  minBookInAdvanceDays: number;
  updatedAt: string | null;
}

interface ApiPolicy {
  global_policy: {
    cancel_cap_enabled: boolean;
    cancel_cap_count: number;
    cancel_cap_cycle_days: number;
    class_window_hours: number;
    pt_window_hours: number;
    leave_carry_over_cap_days: number;
    study_leave_cap: number;
    cross_location_rate_sgd: string;
    part_payment_enabled: boolean;
    check_in_opens_minutes_before: number;
    updated_at: string | null;
  };
  pt_booking_config: {
    book_in_advance_days: number;
    min_book_in_advance_days: number;
    updated_at: string | null;
  };
  /** Every declared leave conflict, lower id first. */
  leave_conflicts: ConflictPair[];
}

/** Two instructors who cannot be away at the same time. Unordered — the backend
 *  stores the lower id first and refuses the reversed row, so the screen holds
 *  them the same way and a pair compares as one string. */
interface ConflictPair {
  instructor_a_id: string;
  instructor_b_id: string;
}

const canonical = (a: string, b: string): ConflictPair =>
  a < b
    ? { instructor_a_id: a, instructor_b_id: b }
    : { instructor_a_id: b, instructor_b_id: a };

const pairKey = (p: ConflictPair) => `${p.instructor_a_id}:${p.instructor_b_id}`;

interface StaffRow {
  id: string;
  name: string;
  role: "admin" | "instructor";
  status: "pending" | "active" | "archived";
}

function emptyPolicy(): PolicyState {
  return {
    cancelCapEnabled: true,
    cancelCapCount: 0,
    cancelCapCycleDays: 0,
    classWindowHours: 0,
    ptWindowHours: 0,
    leaveCarryOverCapDays: 0,
    studyLeaveCap: 1,
    crossLocationRateSgd: 0,
    partPaymentEnabled: true,
    checkInOpensMinutesBefore: 30,
    bookInAdvanceDays: 0,
    minBookInAdvanceDays: 0,
    updatedAt: null,
  };
}

function diffGlobal(saved: PolicyState, draft: PolicyState) {
  const out: Record<string, number | boolean> = {};
  if (saved.cancelCapEnabled !== draft.cancelCapEnabled)
    out.cancel_cap_enabled = draft.cancelCapEnabled;
  if (saved.cancelCapCount !== draft.cancelCapCount)
    out.cancel_cap_count = draft.cancelCapCount;
  if (saved.cancelCapCycleDays !== draft.cancelCapCycleDays)
    out.cancel_cap_cycle_days = draft.cancelCapCycleDays;
  if (saved.classWindowHours !== draft.classWindowHours)
    out.class_window_hours = draft.classWindowHours;
  if (saved.ptWindowHours !== draft.ptWindowHours)
    out.pt_window_hours = draft.ptWindowHours;
  if (saved.leaveCarryOverCapDays !== draft.leaveCarryOverCapDays)
    out.leave_carry_over_cap_days = draft.leaveCarryOverCapDays;
  if (saved.studyLeaveCap !== draft.studyLeaveCap) out.study_leave_cap = draft.studyLeaveCap;
  if (saved.crossLocationRateSgd !== draft.crossLocationRateSgd)
    out.cross_location_rate_sgd = draft.crossLocationRateSgd;
  if (saved.partPaymentEnabled !== draft.partPaymentEnabled)
    out.part_payment_enabled = draft.partPaymentEnabled;
  if (saved.checkInOpensMinutesBefore !== draft.checkInOpensMinutesBefore)
    out.check_in_opens_minutes_before = draft.checkInOpensMinutesBefore;
  return out;
}

export default function PolicyPage() {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [policy, setPolicy] = useState<PolicyState>(emptyPolicy);
  const [draft, setDraft] = useState<PolicyState>(emptyPolicy);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [instructors, setInstructors] = useState<StaffRow[]>([]);
  // Declared leave conflicts are a set, so they are held apart from the numeric
  // policy state and compared as a set — order carries no meaning.
  const [conflicts, setConflicts] = useState<ConflictPair[]>([]);
  const [savedConflicts, setSavedConflicts] = useState<ConflictPair[]>([]);
  const [pickA, setPickA] = useState("");
  const [pickB, setPickB] = useState("");

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      const [r, staff] = await Promise.all([
        api.get<ApiPolicy>("/portal/admin/policy"),
        api.get<{ staff: StaffRow[] }>("/portal/admin/staff"),
      ]);
      setInstructors(staff.staff.filter((m) => m.role === "instructor" && m.status === "active"));
      setConflicts(r.leave_conflicts);
      setSavedConflicts(r.leave_conflicts);
      setPickA("");
      setPickB("");
      const next: PolicyState = {
        cancelCapEnabled: r.global_policy.cancel_cap_enabled,
        cancelCapCount: r.global_policy.cancel_cap_count,
        cancelCapCycleDays: r.global_policy.cancel_cap_cycle_days,
        classWindowHours: r.global_policy.class_window_hours,
        ptWindowHours: r.global_policy.pt_window_hours,
        leaveCarryOverCapDays: r.global_policy.leave_carry_over_cap_days,
        studyLeaveCap: r.global_policy.study_leave_cap,
        crossLocationRateSgd: Number(r.global_policy.cross_location_rate_sgd),
        partPaymentEnabled: r.global_policy.part_payment_enabled,
        checkInOpensMinutesBefore: r.global_policy.check_in_opens_minutes_before,
        bookInAdvanceDays: r.pt_booking_config.book_in_advance_days,
        minBookInAdvanceDays: r.pt_booking_config.min_book_in_advance_days,
        updatedAt: r.global_policy.updated_at,
      };
      setPolicy(next);
      setDraft(next);
    } catch (err) {
      setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const sameSet = (a: string[], b: string[]) =>
    a.length === b.length && a.every((id) => b.includes(id));

  const conflictsChanged = !sameSet(conflicts.map(pairKey), savedConflicts.map(pairKey));

  const nameOf = (id: string) =>
    instructors.find((m) => m.id === id)?.name ?? "A former instructor";
  // The other side of the pair: never the same person, and never a combination
  // already declared — so an invalid pair cannot be built in the first place.
  const pairableWith = (id: string) =>
    instructors.filter(
      (m) => m.id !== id && !conflicts.some((c) => pairKey(c) === pairKey(canonical(id, m.id))),
    );
  // Anyone who still has somebody left to be paired with. Empty once every
  // combination is declared, which is a different empty than "no instructors".
  const pairable = instructors.filter((m) => pairableWith(m.id).length > 0);

  const dirty =
    conflictsChanged ||
    draft.studyLeaveCap !== policy.studyLeaveCap ||
    draft.crossLocationRateSgd !== policy.crossLocationRateSgd ||
    draft.partPaymentEnabled !== policy.partPaymentEnabled ||
    draft.checkInOpensMinutesBefore !== policy.checkInOpensMinutesBefore ||
    draft.cancelCapEnabled !== policy.cancelCapEnabled ||
    draft.cancelCapCount !== policy.cancelCapCount ||
    draft.cancelCapCycleDays !== policy.cancelCapCycleDays ||
    draft.classWindowHours !== policy.classWindowHours ||
    draft.ptWindowHours !== policy.ptWindowHours ||
    draft.leaveCarryOverCapDays !== policy.leaveCarryOverCapDays ||
    draft.bookInAdvanceDays !== policy.bookInAdvanceDays ||
    draft.minBookInAdvanceDays !== policy.minBookInAdvanceDays;
  // Not while the form is off the screen: it is read again after a save.
  const unsaved = useUnsavedChanges(dirty && !loading && !error);

  const ptWindowChanged =
    draft.bookInAdvanceDays !== policy.bookInAdvanceDays ||
    draft.minBookInAdvanceDays !== policy.minBookInAdvanceDays;
  const ptWindowError = ptWindowChanged
    ? ptBookingWindowProblem(draft.minBookInAdvanceDays, draft.bookInAdvanceDays)
    : null;

  // The cap is a headcount of instructors on study leave at once, so the backend
  // accepts 1–99. Say so here rather than letting the save come back refused.
  const capError =
    !Number.isInteger(draft.studyLeaveCap) || draft.studyLeaveCap < 1 || draft.studyLeaveCap > 99
      ? "The study leave cap must be a whole number between 1 and 99 instructors."
      : null;

  // The backend accepts 0–1440 minutes (up to a day ahead). Say so here rather
  // than letting the save come back refused.
  const checkInError =
    !Number.isInteger(draft.checkInOpensMinutesBefore) ||
    draft.checkInOpensMinutesBefore < 0 ||
    draft.checkInOpensMinutesBefore > 1440
      ? "Check-in must open a whole number of minutes between 0 and 1440 before the start."
      : null;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!api || capError || checkInError || ptWindowError) return;
    setSaving(true);
    try {
      const globalDelta: Record<string, unknown> = diffGlobal(policy, draft);
      if (conflictsChanged) globalDelta.leave_conflicts = conflicts;
      const ops: Array<Promise<unknown>> = [];
      if (Object.keys(globalDelta).length > 0) {
        ops.push(api.patch("/portal/admin/policy/global", globalDelta));
      }
      if (ptWindowChanged) {
        ops.push(
          api.patch("/portal/admin/policy/pt", {
            book_in_advance_days: draft.bookInAdvanceDays,
            min_book_in_advance_days: draft.minBookInAdvanceDays,
          }),
        );
      }
      await Promise.all(ops);
      toast.success("Policy saved.");
      await load();
    } catch (err) {
      // A refused save carries its own reason ({ error, message }); show that
      // sentence rather than a status code the admin cannot act on.
      const reason =
        err instanceof ApiError
          ? ((err.body as { message?: string } | null)?.message ??
            `Save failed (HTTP ${err.status}).`)
          : "Save failed.";
      toast.error(reason);
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading policy…
      </div>
    );
  }

  if (error) {
    return (
      <LoadFailure
        what="the cancellation policy"
        onRetry={load}
        className="mx-auto max-w-3xl rounded-xl border border-border bg-card"
      />
    );
  }

  return (
    <div className="mx-auto max-w-3xl">
      {unsaved.dialog}
      <PageHeader
        title="Global Policy"
        description="Single source of truth for customer-initiated class and PT cancellation. Workshops are non-refundable; package purchases are non-cancellable."
      />

      <form onSubmit={handleSave} className="space-y-6">
        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Cancellation cap</h2>
            <p className="mt-0.5 text-xs text-muted">
              How many cancellations return the credit per cycle. Applies universally — no per-customer overrides. Counts class + PT together, late cancellations included.
            </p>
          </header>
          <label className="mb-4 flex max-w-xl cursor-pointer items-start gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={draft.cancelCapEnabled}
              aria-labelledby="cap-enabled-label"
              onClick={() => setDraft({ ...draft, cancelCapEnabled: !draft.cancelCapEnabled })}
              // The before: box widens the hit area to thumb size without growing the switch.
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors before:absolute before:-inset-2 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                draft.cancelCapEnabled ? "bg-accent" : "bg-border"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                  draft.cancelCapEnabled ? "translate-x-5" : "translate-x-0.5"
                }`}
              />
            </button>
            <span className="min-w-0">
              <span id="cap-enabled-label" className="block text-sm font-medium text-ink">
                Limit refunded cancellations
              </span>
              <span className="mt-0.5 block text-xs text-muted">
                Cancellations are still recorded while this is off, so switching it back on counts
                the ones already made in the current cycle.
              </span>
            </span>
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="cap-count">Max cancellations</Label>
              <Input
                id="cap-count"
                type="number"
                min={0}
                max={999}
                disabled={!draft.cancelCapEnabled}
                value={draft.cancelCapCount}
                onChange={(e) =>
                  setDraft({ ...draft, cancelCapCount: Number(e.target.value) })
                }
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cap-cycle">Cycle (days)</Label>
              <Input
                id="cap-cycle"
                type="number"
                min={1}
                max={365}
                disabled={!draft.cancelCapEnabled}
                value={draft.cancelCapCycleDays}
                onChange={(e) =>
                  setDraft({ ...draft, cancelCapCycleDays: Number(e.target.value) })
                }
              />
            </div>
          </div>
          {/* The sentence sits in one span: as bare flex children its pieces
              were separate columns that could not wrap, and ran off a phone. */}
          <p className="mt-3 flex items-start gap-1.5 text-xs text-muted">
            <Info className="mt-0.5 h-3 w-3 shrink-0" />
            {draft.cancelCapEnabled ? (
              <span>
                Currently:{" "}
                <span className="font-medium text-ink">
                  {draft.cancelCapCount} cancellations per {draft.cancelCapCycleDays} days
                </span>
                . No-shows do not count toward this cap.
              </span>
            ) : (
              <span className="font-medium text-ink">
                No cap — every cancellation made in time returns the credit.
              </span>
            )}
          </p>
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Cross-Location Add-On</h2>
            <p className="mt-0.5 text-xs text-muted">
              The monthly rate for adding the second studio to an Unlimited Plan. A plan is
              charged this rate for every month it has left, part months rounded up. Repricing
              affects future purchases only — every Add-On already sold keeps what its member paid.
            </p>
          </header>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="xloc-rate">Rate per month (SGD)</Label>
              <Input
                id="xloc-rate"
                type="number"
                min={0}
                step="0.01"
                value={draft.crossLocationRateSgd}
                onChange={(e) =>
                  setDraft({ ...draft, crossLocationRateSgd: Number(e.target.value) })
                }
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Part Payment</h2>
            <p className="mt-0.5 text-xs text-muted">
              Let customers split one purchase across two cards, for cards with a
              daily limit below the price. Off by default. Turning it off hides the
              option at checkout; purchases already part-paid can still be finished,
              because the alternative is money you are holding against a balance
              nobody is allowed to clear.
            </p>
          </header>
          <label className="flex max-w-xl cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={draft.partPaymentEnabled}
              onChange={(e) =>
                setDraft({ ...draft, partPaymentEnabled: e.target.checked })
              }
              className="mt-0.5 h-4 w-4 rounded border-border"
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-ink">
                Offer Part Payment at checkout
              </span>
              <span className="mt-0.5 block text-xs text-muted">
                Nothing is granted, and no workshop place is held, until the balance
                reaches zero. A part-paid purchase shows on the customer&apos;s page
                here under Partial payments.
              </span>
            </span>
          </label>
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Cancellation windows</h2>
            <p className="mt-0.5 text-xs text-muted">
              Customers can always cancel a class before it starts; the window decides whether the credit comes back. A class cancelled inside it is a late cancellation: the credit is kept, and it counts toward the cap. A PT session can only be cancelled by the customer before its window. The class window applies to every class.
            </p>
          </header>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="class-window">Class window (hours)</Label>
              <Input
                id="class-window"
                type="number"
                min={0}
                max={8760}
                value={draft.classWindowHours}
                onChange={(e) =>
                  setDraft({ ...draft, classWindowHours: Number(e.target.value) })
                }
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pt-window">PT window (hours)</Label>
              <Input
                id="pt-window"
                type="number"
                min={0}
                max={8760}
                value={draft.ptWindowHours}
                onChange={(e) =>
                  setDraft({ ...draft, ptWindowHours: Number(e.target.value) })
                }
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Check-in window</h2>
            <p className="mt-0.5 text-xs text-muted">
              How early before a class or PT session starts a member can be checked in at the
              door. Scanning a code closes at the end of the session&apos;s day; ticking the
              roster by hand stays open afterwards for cleaning up.
            </p>
          </header>
          <div className="max-w-xs space-y-1.5">
            <Label htmlFor="check-in-opens">Opens before start (minutes)</Label>
            <Input
              id="check-in-opens"
              type="number"
              min={0}
              max={1440}
              value={draft.checkInOpensMinutesBefore}
              onChange={(e) =>
                setDraft({ ...draft, checkInOpensMinutesBefore: Number(e.target.value) })
              }
            />
          </div>
          {checkInError && (
            <p role="alert" className="mt-2 text-xs text-error">
              {checkInError}
            </p>
          )}
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">PT booking horizon</h2>
            <p className="mt-0.5 text-xs text-muted">
              How many days ahead of today customers can propose a Private Training session:
              no sooner than the minimum, no later than the maximum.
            </p>
          </header>
          <div className="grid max-w-md gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pt-horizon-min">Book in advance, at least (days)</Label>
              <Input
                id="pt-horizon-min"
                type="number"
                min={1}
                max={365}
                value={draft.minBookInAdvanceDays}
                onChange={(e) =>
                  setDraft({ ...draft, minBookInAdvanceDays: Number(e.target.value) })
                }
                aria-invalid={Boolean(ptWindowError)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pt-horizon">Book in advance, at most (days)</Label>
              <Input
                id="pt-horizon"
                type="number"
                min={1}
                max={365}
                value={draft.bookInAdvanceDays}
                onChange={(e) =>
                  setDraft({ ...draft, bookInAdvanceDays: Number(e.target.value) })
                }
                aria-invalid={Boolean(ptWindowError)}
              />
            </div>
          </div>
          {ptWindowError && (
            <p role="alert" className="mt-2 text-xs text-error">
              {ptWindowError}
            </p>
          )}
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Leave carry-over</h2>
            <p className="mt-0.5 text-xs text-muted">
              The most unused annual days an instructor can take into the next leave year.
              Applies studio-wide — an instructor&apos;s yearly assigned days are set on their
              own staff profile.
            </p>
          </header>
          <div className="max-w-xs space-y-1.5">
            <Label htmlFor="leave-carry-cap">Carry-over cap (days)</Label>
            <Input
              id="leave-carry-cap"
              type="number"
              min={0}
              max={365}
              value={draft.leaveCarryOverCapDays}
              onChange={(e) =>
                setDraft({ ...draft, leaveCarryOverCapDays: Number(e.target.value) })
              }
            />
          </div>
          <p className="mt-3 inline-flex items-start gap-1.5 text-xs text-muted">
            <Info className="mt-0.5 h-3 w-3 shrink-0" />
            Medical leave never carries over, and a change here applies to the next leave year
            onwards — pools already opened do not move.
          </p>
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Study leave cap</h2>
            <p className="mt-0.5 text-xs text-muted">
              The most instructors who may be on study leave at the same moment, across the whole
              studio. Measured as a peak across the requested dates, so leave that never coincides
              never reaches the cap. Medical leave counts toward it and is never refused by it.
            </p>
          </header>
          <div className="max-w-xs space-y-1.5">
            <Label htmlFor="study-cap">Cap (instructors)</Label>
            <Input
              id="study-cap"
              type="number"
              min={1}
              max={99}
              value={draft.studyLeaveCap}
              onChange={(e) => setDraft({ ...draft, studyLeaveCap: Number(e.target.value) })}
            />
          </div>
          {capError && (
            <p role="alert" className="mt-2 text-xs text-error">
              {capError}
            </p>
          )}
        </section>

        <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-6">
          <header className="mb-4">
            <h2 className="text-base font-semibold text-ink">Leave conflicts</h2>
            <p className="mt-0.5 text-xs text-muted">
              Pairs of instructors who cannot be away at the same time. Declaring a pair refuses
              new leave that overlaps the other&apos;s; leave already approved is never revoked.
            </p>
          </header>

          {conflicts.length === 0 ? (
            <p className="text-xs text-muted">
              No conflicts declared — no leave is being refused on these grounds.
            </p>
          ) : (
            <>
              <ul className="max-h-64 space-y-1 overflow-y-auto rounded-lg border border-border bg-paper p-2">
                {conflicts.map((p) => {
                  const pair = `${nameOf(p.instructor_a_id)} and ${nameOf(p.instructor_b_id)}`;
                  return (
                    <li
                      key={pairKey(p)}
                      className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-sm text-ink"
                    >
                      <span className="min-w-0 break-words">{pair}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove the conflict between ${pair}`}
                        onClick={() =>
                          setConflicts(conflicts.filter((c) => pairKey(c) !== pairKey(p)))
                        }
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
              <p className="mt-1.5 text-xs text-muted">
                {conflicts.length} {conflicts.length === 1 ? "conflict" : "conflicts"} declared.
              </p>
            </>
          )}

          {instructors.length < 2 ? (
            <p className="mt-4 text-xs text-muted">
              A conflict needs two active instructors, and the studio has{" "}
              {instructors.length === 0 ? "none" : "only one"} — there is nobody to pair yet.
            </p>
          ) : pairable.length === 0 ? (
            <p className="mt-4 text-xs text-muted">
              Every combination of instructors is already declared — there is no pair left to
              add.
            </p>
          ) : (
            <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="conflict-a">Instructor</Label>
                <select
                  id="conflict-a"
                  className="h-10 w-full rounded-md border border-border bg-card px-2 text-sm text-ink sm:w-48"
                  value={pickA}
                  onChange={(e) => {
                    setPickA(e.target.value);
                    setPickB("");
                  }}
                >
                  <option value="">Choose…</option>
                  {pairable.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="conflict-b">Cannot be away with</Label>
                <select
                  id="conflict-b"
                  className="h-10 w-full rounded-md border border-border bg-card px-2 text-sm text-ink sm:w-48"
                  value={pickB}
                  disabled={pickA === ""}
                  onChange={(e) => setPickB(e.target.value)}
                >
                  <option value="">Choose…</option>
                  {pairableWith(pickA).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                type="button"
                variant="ghost"
                disabled={pickA === "" || pickB === ""}
                onClick={() => {
                  setConflicts([...conflicts, canonical(pickA, pickB)]);
                  setPickA("");
                  setPickB("");
                }}
              >
                <Plus className="h-4 w-4" /> Add
              </Button>
            </div>
          )}
        </section>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs text-muted">
            {policy.updatedAt
              ? `Last updated ${formatDateTime(timezone, policy.updatedAt)}`
              : "Not yet saved."}
          </span>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={!dirty || saving}
              onClick={() => {
                setDraft(policy);
                setConflicts(savedConflicts);
                setPickA("");
                setPickB("");
              }}
            >
              Reset
            </Button>
            <Button
              type="submit"
              disabled={!dirty || saving || capError !== null || checkInError !== null || ptWindowError !== null}
            >
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Saving…
                </>
              ) : (
                <>
                  <Save className="h-4 w-4" /> Save policy
                </>
              )}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
