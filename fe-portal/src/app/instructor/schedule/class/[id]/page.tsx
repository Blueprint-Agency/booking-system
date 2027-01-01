"use client";
import { use, useState } from "react";
import { Ban } from "lucide-react";
import { Button } from "@/components/ui";
import { ClassRoster, SeatStats, Stat } from "@/components/schedule/class-roster";
import { WaitlistPanel } from "@/components/schedule/waitlist-panel";
import {
  DetailField,
  DetailFrame,
  DetailSection,
  DifficultyBadge,
  ErrorDetail,
  LoadingDetail,
  StateBadge,
  type DetailBack,
} from "@/components/schedule/event-detail";
import { DeskLink } from "@/components/check-in/desk-link";
import { SessionHeader, SessionTabs } from "@/components/schedule/session-tabs";
import { CancelClassDialog } from "@/components/schedule/cancel-class-dialog";
import { bookingsToCancel, offersAddMember, placesTaken } from "@/lib/class-seats";
import { useClassDetail } from "@/lib/use-class-detail";
import { useWorkspace } from "@/lib/workspace-context";
import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError } from "@/lib/api";
import { computeEventState } from "@/lib/event-state";
import { formatDate, formatTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { fetchInstructorClass, type InstructorClassDetail } from "@/lib/schedule";
import { ruleSentence } from "@/lib/package-rule";

const BACK: DetailBack = { href: "/instructor/schedule", label: "Back to My schedule" };

function classError(err: unknown): string {
  // A switch's refusal is a 403 too, so it is named before ownership is.
  const refused = permissionRefusal(err);
  if (refused) return refused;
  if (!(err instanceof ApiError)) return "Network error";
  if (err.status === 403) return "This class is not one you are teaching.";
  return err.status === 404 ? "Class not found." : `HTTP ${err.status}`;
}

/**
 * An instructor's own class (spec-waitlist.md §10), drawn as the Admin's class
 * page is: tabs for the roster, with Add member into a free online seat, else a
 * buffer seat (or the waitlist) before, during or after the class; the
 * waitlist; and the class's details and seats. Without
 * Manage rosters the roster and the
 * line stay; Add member, Cancel and the line's actions go. With Schedule
 * classes they may cancel the class. No pay and no editing — those are the
 * admin's.
 */
export default function InstructorClassPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, firstLoad, error, changed } = useClassDetail({
    id,
    read: fetchInstructorClass,
    describeError: classError,
  });

  if (firstLoad) return <LoadingDetail back={BACK} label="class" />;
  if (error || !data) return <ErrorDetail back={BACK} kind="Class" message={error ?? "Class not found."} />;
  return <ClassPage data={data} onChanged={changed} />;
}

function ClassPage({ data, onChanged }: { data: InstructorClassDetail; onChanged: () => void | Promise<void> }) {
  const { may } = useWorkspace();
  const timezone = useStudioZone();
  // Add member (and its waitlist offer), Cancel and the Waitlist actions are
  // Manage rosters; the roster and the line are not.
  const managesRosters = may("manage_rosters");
  // Cancelling the class is Schedule classes'.
  const canSchedule = may("schedule_classes");
  const [cancelOpen, setCancelOpen] = useState(false);
  const state = computeEventState({
    startsAt: data.starts_at,
    endsAt: data.ends_at,
    lifecycle: data.lifecycle,
  });
  const title = data.class_type?.name ?? "Class";
  const time = `${formatTime(timezone, data.starts_at)} – ${formatTime(timezone, data.ends_at)}`;
  const canCancel = canSchedule && data.lifecycle === "active" && state !== "completed";

  return (
    <DetailFrame back={BACK}>
      <SessionHeader
        title={title}
        state={state}
        session={data}
        places={placesTaken(data)}
        action={
          data.lifecycle === "active" && (
            <DeskLink role="instructor" session={`class:${data.id}`} startsAt={data.starts_at} locationId={null} />
          )
        }
      />

      <CancelClassDialog
        role="instructor"
        target={
          cancelOpen
            ? { id: data.id, label: title, startsAt: data.starts_at, bookedCount: bookingsToCancel(data.attendance.totals), waitingCount: data.waiting }
            : null
        }
        onClose={() => setCancelOpen(false)}
        onCancelled={async () => {
          setCancelOpen(false);
          await onChanged();
        }}
      />

      <SessionTabs
        label="This class"
        tabs={[
          {
            value: "roster",
            label: "Roster",
            panel: (
              <ClassRoster
                role="instructor"
                data={data}
                canAdd={offersAddMember({ kind: "class", cancelled: data.lifecycle === "cancelled", managesRosters })}
                onChanged={onChanged}
              />
            ),
          },
          {
            value: "waitlist",
            label: `Waitlist (${data.waitlist.length})`,
            panel: (
              <WaitlistPanel
                role="instructor"
                classId={data.id}
                data={data}
                canAct={managesRosters && state === "scheduled"}
                onChanged={onChanged}
              />
            ),
          },
          {
            value: "details",
            label: "Class details",
            panel: (
              <>
                <DetailSection
                  action={
                    canCancel && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setCancelOpen(true)}
                        className="text-error hover:text-error"
                      >
                        <Ban className="h-4 w-4" />
                        Cancel class
                      </Button>
                    )
                  }
                >
                  <DetailField label="Status">
                    <StateBadge state={state} />
                  </DetailField>
                  <DetailField label="Date" value={formatDate(timezone, data.starts_at)} />
                  <DetailField label="Time" value={time} />
                  <DetailField label="Location" value={data.location?.name ?? "—"} />
                  <DetailField label="Room" value={data.room?.name ?? "—"} />
                  <DetailField label="Difficulty">
                    <DifficultyBadge difficulty={data.difficulty} />
                  </DetailField>
                  <DetailField label="Accepts" value={ruleSentence(data.package_rule)} />
                </DetailSection>
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <SeatStats seats={data} />
                  <Stat label="Credit cost" value={`${data.credit_cost} credit${data.credit_cost === 1 ? "" : "s"}`} />
                </div>
              </>
            ),
          },
        ]}
      />
    </DetailFrame>
  );
}
