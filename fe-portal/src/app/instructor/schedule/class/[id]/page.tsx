"use client";
import { use, useState } from "react";
import { Ban } from "lucide-react";
import { Button } from "@/components/ui";
import { SeatStats, Stat } from "@/components/schedule/seat-stats";
import {
  DetailField,
  DetailSection,
  DifficultyBadge,
  ErrorDetail,
  LoadingDetail,
  StateBadge,
  type DetailBack,
} from "@/components/schedule/event-detail";
import { SessionPage } from "@/components/schedule/session-page";
import { CancelClassDialog } from "@/components/schedule/cancel-class-dialog";
import { bookingsToCancel, offersAddMember } from "@/lib/class-seats";
import { useSessionDetail } from "@/lib/use-session-detail";
import { useWorkspace } from "@/lib/workspace-context";
import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError } from "@/lib/api";
import { computeEventState } from "@/lib/event-state";
import { formatDate, formatTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { fetchInstructorClass, type InstructorClassDetail } from "@/lib/schedule";
import { ruleSentence } from "@/lib/package-rule";

const BACK: DetailBack = { href: "/instructor/schedule", label: "Schedule" };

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
 * page is: its details and seats, and on the Attendance tab its client list,
 * with Add member into a free online seat, else a buffer seat (or the waitlist)
 * before, during or after the class. Without Manage rosters the list and the
 * line stay; Add member, Cancel and the line's actions go. With Schedule
 * classes they may cancel the class. No pay and no editing — those are the
 * admin's.
 */
export default function InstructorClassPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, firstLoad, error, stale, changed } = useSessionDetail({
    id,
    read: fetchInstructorClass,
    describeError: classError,
  });

  if (firstLoad) return <LoadingDetail back={BACK} label="class" />;
  if (error || !data) return <ErrorDetail back={BACK} kind="Class" message={error ?? "Class not found."} />;
  return <ClassPage data={data} stale={stale} onChanged={changed} />;
}

function ClassPage({
  data,
  stale,
  onChanged,
}: {
  data: InstructorClassDetail;
  stale: boolean;
  onChanged: () => void | Promise<void>;
}) {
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
    <SessionPage
      role="instructor"
      back={BACK}
      kind="class"
      title={title}
      data={data}
      stale={stale}
      canAdd={offersAddMember({ kind: "class", cancelled: data.lifecycle === "cancelled", managesRosters })}
      waitlist={data}
      canWorkWaitlist={managesRosters && data.lifecycle === "active"}
      onChanged={onChanged}
      details={
        <div className="flex flex-col gap-4 [&>section]:my-0">
          <DetailSection
            title={null}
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
          <div className="grid grid-cols-2 gap-3 max-[259px]:grid-cols-1 lg:grid-cols-4">
            <SeatStats seats={data} />
            <Stat label="Credit cost" value={`${data.credit_cost} credit${data.credit_cost === 1 ? "" : "s"}`} />
          </div>
        </div>
      }
    >
      <CancelClassDialog
        role="instructor"
        target={
          cancelOpen
            ? { id: data.id, label: title, startsAt: data.starts_at, bookedCount: bookingsToCancel(data.attendance.totals), waitingCount: state === "scheduled" ? data.waiting : 0 }
            : null
        }
        onClose={() => setCancelOpen(false)}
        onCancelled={async () => {
          setCancelOpen(false);
          await onChanged();
        }}
      />
    </SessionPage>
  );
}
