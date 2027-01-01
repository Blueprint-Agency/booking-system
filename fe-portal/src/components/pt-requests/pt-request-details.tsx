"use client";
import { Button, Facts } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDateTime, formatShortDateTime, formatTime } from "@/lib/formatters";
import { scheduledCancelOffer, sessionTypeLabel } from "@/lib/pt-manual";
import {
  type ApiPtRequest,
  PT_STATUS,
  ptClassTypeName,
  ptPartnerDisplay,
  ptSessionOutcome,
  ptSlotLabel,
} from "@/lib/pt-requests";
import { STATUS } from "@/lib/status";
import { RequestText } from "./request-text";

/** What an Admin's row opens: all of the request, then what can be done with it. */
export function PtRequestDetails({
  request: r,
  onSchedule,
  onCancel,
}: {
  request: ApiPtRequest;
  onSchedule: () => void;
  onCancel: () => void;
}) {
  const timezone = useStudioZone();
  // Staff put a manual session on the Schedule: the member asked for
  // nothing, so there are no proposed slots, class type, message or binding.
  const manual = r.origin === "portal";
  const cancelOffer = scheduledCancelOffer(r);
  const needsAccount = r.session_type === "2on1" && !r.co_client?.clientId;
  return (
    <>
      <Facts
        items={[
          ["Format", sessionTypeLabel(r.session_type)],
          ["Preferred class type", !manual && ptClassTypeName(r.class_type)],
          ["Proposed slots", !manual && (r.slots.map((s) => ptSlotLabel(timezone, s)).join("\n") || "–")],
          ["Location", r.location.name],
          ["Bound instructor", !manual && (r.bound_instructor?.name ?? "Open to any instructor")],
          ["Partner", r.session_type === "2on1" && `${ptPartnerDisplay(r)}${needsAccount ? "\nNeeds an account" : ""}`],
          [
            "Scheduled session",
            r.session && (
              <>
                {formatShortDateTime(timezone, r.session.starts_at)} to {formatTime(timezone, r.session.ends_at)}
                {"\n"}
                {[r.session.instructor_name, r.session.room_name].filter(Boolean).join(", ") || "–"}
                {"\n"}
                <Link href={`/admin/schedule/pt/${r.session.id}`} className="tap-area text-accent hover:underline">
                  Open session
                </Link>
              </>
            ),
          ],
          ["Session", ptSessionOutcome(r)],
          [manual ? "Added by staff" : "Submitted", formatDateTime(timezone, r.created_at)],
          [STATUS[PT_STATUS[r.status]].label, r.status !== "pending" && r.resolved_at && formatShortDateTime(timezone, r.resolved_at)],
        ]}
      />
      <RequestText label="Message">{manual ? null : r.message}</RequestText>
      <RequestText label="Note to the member (time changed)">{r.schedule_note}</RequestText>
      <RequestText label="Reason for cancelling">{r.cancel_note}</RequestText>
      {r.status === "pending" && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={onSchedule}>Schedule</Button>
          <Button variant="secondary" onClick={onCancel}>
            Cancel request
          </Button>
        </div>
      )}
      {r.status === "scheduled" &&
        (cancelOffer === "started" ? (
          <p className="text-sm text-muted">This session has started, so it can no longer be cancelled.</p>
        ) : (
          <Button variant="secondary" onClick={onCancel}>
            {cancelOffer === "cancel_session" ? "Cancel session" : "Cancel request"}
          </Button>
        ))}
    </>
  );
}
