"use client";
// Who is on a manual private session (staff put it on with no member request),
// changed from its Details while it is to come: remove one member (refunded on
// their own package, the others stay), fill a free seat through the same
// package pick and Add anyway band as Add manually, and — an Admin's alone —
// change the type, a downgrade confirming who leaves and an upgrade asking for
// the partner through that same row. Any other session has nothing to change
// here, and nothing is drawn: who is on it is its Attendance tab's.

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button, confirmAction, Notice } from "@/components/ui";
import { AddSeatForm } from "@/components/schedule/pt-seat";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { computeEventState } from "@/lib/event-state";
import { keepFocus } from "@/lib/use-modal-focus";
import type { StaffRole } from "@/lib/class-seats";
import type { InstructorPtDetail, SchedulePtAttendee } from "@/lib/schedule";
import {
  addMemberBody,
  addSessionMember,
  canAddMember,
  canAddPastMember,
  canCancelSession,
  downgradeConfirm,
  isManual,
  removeSessionMember,
  retypeBody,
  retypeSession,
  seatLimit,
  sessionActionErrorMessage,
} from "@/lib/pt-manual";
import { confirmPast } from "@/lib/past-time";

export function PtSessionMembers({
  role,
  data,
  onChanged,
}: {
  role: StaffRole;
  data: InstructorPtDetail;
  onChanged: () => void | Promise<void>;
}) {
  const { api, may } = useWorkspace();
  const timezone = useStudioZone();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [upgrading, setUpgrading] = useState(false);

  const state = computeEventState({ startsAt: data.starts_at, endsAt: data.ends_at, lifecycle: data.lifecycle });
  // Once it has ended its seats were used; the backend refuses `session_ended`.
  // Changing who is on a private session is Manage PT sessions' (an Admin always
  // may); without it the list still reads, and the actions are gone.
  const pastSeat = canAddPastMember(data);
  const editable = isManual(data) && may("take_pt_bookings") && (state === "scheduled" || state === "ongoing" || pastSeat);
  const limit = seatLimit(data.session_type);
  const onIt = data.clients.map((c) => c.id);

  async function run(key: string, action: () => Promise<unknown>, fallback: string) {
    if (!api) return;
    const restoreFocus = keepFocus();
    setBusy(key);
    setErr(null);
    try {
      await action();
      await onChanged();
    } catch (e) {
      setErr(sessionActionErrorMessage(e, fallback, timezone));
    } finally {
      setBusy(null);
      restoreFocus();
    }
  }

  async function remove(cl: SchedulePtAttendee) {
    if (!api) return;
    const agreed = await confirmAction({
      title: `Remove ${cl.name} from this session?`,
      body: "They get their session back on their own package, unless that package has been refunded.",
      action: "Remove",
    });
    if (!agreed) return;
    void run(cl.id, () => removeSessionMember(api, role, data.id, cl.id), "Couldn't remove them");
  }

  async function downgrade() {
    if (!api) return;
    // The question, then who it takes off and what they get back.
    const [title, body] = downgradeConfirm(data.clients).split("? ");
    const agreed = await confirmAction({ title: body ? `${title}?` : title, body, action: "Change to 1-on-1" });
    if (!agreed) return;
    void run("retype", () => retypeSession(api, timezone, data.id, { session_type: "1on1" }), "Couldn't change the type");
  }

  const retypeControl =
    // A session that has ended keeps its type.
    role === "admin" && !upgrading && state !== "completed" ? (
      data.session_type === "2on1" ? (
        // Giving a session back by changing its type is refused from the start,
        // as a cancel is: offered only while Cancel session is.
        canCancelSession(data) && (
          <Button type="button" variant="ghost" size="sm" onClick={downgrade} disabled={busy !== null}>
            {busy === "retype" && <Loader2 className="h-4 w-4 animate-spin" />}
            Change to 1-on-1
          </Button>
        )
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setUpgrading(true);
            setAdding(false);
          }}
          disabled={busy !== null}
        >
          Change to 2-on-1
        </Button>
      )
    ) : null;

  if (!editable) return null;
  return (
    <section className="rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">
          Members, {data.clients.length} of {limit}
        </h2>
        {retypeControl}
      </div>

      {data.clients.length === 0 ? (
        <p className="text-sm text-muted">No members on this session.</p>
      ) : (
        <ul className="divide-y divide-border">
          {data.clients.map((cl) => (
            <li key={cl.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5 text-sm">
              <span className="min-w-0 flex-1 break-words text-ink">{cl.name}</span>
              {/* The last member off is a cancel, not a removal: use Cancel session. */}
              {canCancelSession(data) && data.clients.length > 1 && cl.check_in_state !== "attended" && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-error hover:text-error"
                  onClick={() => remove(cl)}
                  disabled={busy !== null}
                  aria-label={`Remove ${cl.name}`}
                >
                  {busy === cl.id && <Loader2 className="h-4 w-4 animate-spin" />}
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {err && (
        <Notice tone="red" className="mt-3">
          {err}
        </Notice>
      )}

      {upgrading && api && (
        <div className="mt-4">
          <AddSeatForm
            role={role}
            sessionType="2on1"
            instructorId={data.main_instructor_id}
            startsAt={data.starts_at}
            exclude={onIt}
            submitLabel="Change to 2-on-1"
            hint="The partner pays one session from their own package."
            build={(seat) => retypeBody("2on1", seat)}
            send={(body) => retypeSession(api, timezone, data.id, body)}
            onDone={async () => {
              setUpgrading(false);
              await onChanged();
            }}
            onCancel={() => setUpgrading(false)}
          />
        </div>
      )}

      {!upgrading && (canAddMember(data) || pastSeat) && api && (
        <div className="mt-4">
          {adding ? (
            <AddSeatForm
              role={role}
              sessionType={data.session_type}
              instructorId={data.main_instructor_id}
              startsAt={data.starts_at}
              exclude={onIt}
              submitLabel="Add member"
              build={addMemberBody}
              send={async (body) => {
                const past = await confirmPast("session", timezone, { startsAt: new Date(data.starts_at) });
                if (!past) return false;
                return addSessionMember(api, timezone, role, data.id, { ...body, ...past });
              }}
              onDone={async () => {
                setAdding(false);
                await onChanged();
              }}
              onCancel={() => setAdding(false)}
            />
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setAdding(true)}
              disabled={busy !== null}
            >
              Add member
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
