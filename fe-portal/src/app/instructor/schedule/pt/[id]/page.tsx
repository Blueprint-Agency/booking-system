"use client";
import { use, useState } from "react";
import { Ban } from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { PtSessionMembers } from "@/components/schedule/pt-session-members";
import { CancelPtDialog } from "@/components/pt-requests/cancel-pt-dialog";
import {
  DetailField,
  DetailSection,
  ErrorDetail,
  LoadingDetail,
  StateBadge,
  type DetailBack,
} from "@/components/schedule/event-detail";
import { SessionPage } from "@/components/schedule/session-page";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { computeEventState } from "@/lib/event-state";
import { useSessionDetail } from "@/lib/use-session-detail";
import { formatDate, formatTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { fetchInstructorPt, type InstructorPtDetail } from "@/lib/schedule";
import {
  canCancelSession,
  cancelSession,
  isManual,
  ptCancelConfirm,
  sessionActionErrorMessage,
  sessionTypeLabel,
} from "@/lib/pt-manual";

const BACK: DetailBack = { href: "/instructor/schedule", label: "Schedule" };

function ptError(err: unknown): string {
  if (!(err instanceof ApiError)) return "Network error";
  if (err.status === 403) return "This session is not one you are teaching.";
  return err.status === 404 ? "Private session not found." : `HTTP ${err.status}`;
}

/**
 * A private session the instructor runs, drawn as the Admin's session page is:
 * its details, with the Admin's member actions on a manual one — remove a
 * member, fill a free seat — and cancelling it, and its clients on Attendance. No pay, no editing and no type change: those are the
 * admin's.
 */
export default function InstructorPtPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, firstLoad, error, stale, changed } = useSessionDetail({ id, read: fetchInstructorPt, describeError: ptError });

  if (firstLoad) return <LoadingDetail back={BACK} label="private session" />;
  if (error || !data)
    return <ErrorDetail back={BACK} kind="Private session" message={error ?? "Private session not found."} />;
  return <PrivateSession data={data} stale={stale} onChanged={changed} />;
}

function PrivateSession({
  data,
  stale,
  onChanged,
}: {
  data: InstructorPtDetail;
  stale: boolean;
  onChanged: () => void | Promise<void>;
}) {
  const { api, may } = useWorkspace();
  const timezone = useStudioZone();
  // Cancelling a private session they run is Take PT bookings'.
  const canTakePt = may("take_pt_bookings");
  const [cancelOpen, setCancelOpen] = useState(false);
  const state = computeEventState({ startsAt: data.starts_at, endsAt: data.ends_at, lifecycle: data.lifecycle });
  const typeLabel = sessionTypeLabel(data.session_type);
  const time = `${formatTime(timezone, data.starts_at)} – ${formatTime(timezone, data.ends_at)}`;

  async function cancelWithNote(note: string | null) {
    if (!api || !data.pt_request_id) return;
    await cancelSession(api, "instructor", data.pt_request_id, note);
    await onChanged();
  }

  return (
    <SessionPage
      role="instructor"
      back={BACK}
      kind="pt"
      title={`Private session · ${typeLabel}`}
      badge={isManual(data) && <Badge tone="neutral">Manual</Badge>}
      data={data}
      stale={stale}
      onChanged={onChanged}
      details={
        <div className="flex flex-col gap-4 [&>section]:my-0">
          <DetailSection
            title={null}
            action={
              canCancelSession(data) &&
              data.pt_request_id &&
              canTakePt && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setCancelOpen(true)}
                  className="text-error hover:text-error"
                >
                  <Ban className="h-4 w-4" />
                  Cancel session
                </Button>
              )
            }
          >
            <DetailField label="Status">
              <StateBadge state={state} />
            </DetailField>
            <DetailField label="Date" value={formatDate(timezone, data.starts_at)} />
            <DetailField label="Time" value={time} />
            <DetailField label="Format" value={typeLabel} />
            <DetailField label="Location" value={data.location?.name ?? "—"} />
            <DetailField label="Room" value={data.room?.name ?? "—"} />
          </DetailSection>
          <PtSessionMembers role="instructor" data={data} onChanged={onChanged} />
        </div>
      }
    >
      <CancelPtDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Cancel session"
        consequence={ptCancelConfirm(data)}
        onConfirm={cancelWithNote}
        errorMessage={(e) => sessionActionErrorMessage(e, "Couldn't cancel the session", timezone)}
      />
    </SessionPage>
  );
}
