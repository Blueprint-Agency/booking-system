"use client";
import { useRef } from "react";
import Link from "next/link";
import { X } from "lucide-react";
import { Avatar, Badge, Button } from "@/components/ui";
import { formatRelative, formatShortDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useModalFocus } from "@/lib/use-modal-focus";
import {
  type ApiPtRequest,
  PT_STATUS_TONE,
  ptPartnerDisplay,
  ptRefundLabel,
  ptStatusLabel,
  ptClassTypeName,
  ptSlotLabel,
} from "@/lib/pt-requests";
import { scheduledCancelOffer } from "@/lib/pt-manual";

export function PtRequestDrawer({
  request,
  onSchedule,
  onCancel,
  onClose,
}: {
  request: ApiPtRequest;
  onSchedule: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const partnerNeedsAccount =
    request.session_type === "2on1" && !request.co_client?.clientId;
  // Staff put a manual session on the Schedule: the member asked for
  // nothing, so there are no proposed slots, class type, message or binding.
  const manual = request.origin === "portal";
  const cancelOffer = scheduledCancelOffer(request);
  const panel = useRef<HTMLDivElement>(null);
  useModalFocus(panel, { onEscape: onClose });
  return (
    <div className="fixed inset-0 z-40 flex justify-end pr-[env(safe-area-inset-right)]">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={`${manual ? "Private session with" : "PT request from"} ${request.client.name}`}
        tabIndex={-1}
        className="relative z-50 h-full w-full max-w-md overflow-y-auto overscroll-contain bg-card p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-xl outline-none sm:p-6"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-2 top-2 inline-flex items-center justify-center rounded-md p-2.5 text-muted hover:bg-paper hover:text-ink sm:right-4 sm:top-4 sm:p-1"
          aria-label="Close"
        >
          <X className="h-4 w-4" />
        </button>
        <div className="mb-4 flex items-center gap-3 pr-10 sm:pr-8">
          <Avatar name={request.client.name} src={request.client.photo_url} size={40} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="break-words text-base font-semibold text-ink">{request.client.name}</h2>
              {manual && <Badge tone="neutral">Manual</Badge>}
            </div>
            <div className="text-xs text-muted">
              {manual ? "Added by staff" : "Submitted"} {formatRelative(request.created_at)}
            </div>
          </div>
        </div>
        <dl className="space-y-3 border-y border-border py-4 text-sm">
          <Row label="Format">
            {request.session_type === "1on1" ? "1-on-1" : "2-on-1"}
          </Row>
          {!manual && <Row label="Preferred class type">{ptClassTypeName(request.class_type)}</Row>}
          <Row label="Location">{request.location.name}</Row>
          {!manual && (
            <Row label="Bound instructor">
              {request.bound_instructor ? (
                request.bound_instructor.name
              ) : (
                <span className="text-muted">Open to any instructor</span>
              )}
            </Row>
          )}
          {request.session_type === "2on1" && (
            <Row label="Partner">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 break-all">{ptPartnerDisplay(request)}</span>
                {partnerNeedsAccount && <Badge tone="accent">needs account</Badge>}
              </div>
            </Row>
          )}
          {!manual && (
            <Row label="Proposed slots">
              <ul className="space-y-0.5">
                {request.slots.map((s, i) => (
                  <li key={i} className="text-ink">
                    {ptSlotLabel(timezone, s)}
                  </li>
                ))}
              </ul>
            </Row>
          )}
          {!manual && request.message && (
            <Row label="Message">
              <blockquote className="break-words rounded-md border-l-2 border-border bg-paper p-2 italic">
                {request.message}
              </blockquote>
            </Row>
          )}
          <Row label="Status">
            <Badge tone={PT_STATUS_TONE[request.status]}>
              {ptStatusLabel(request)}
            </Badge>
          </Row>
          {ptRefundLabel(request.refund_outcome) && (
            <Row label="Session">
              {ptRefundLabel(request.refund_outcome)}
            </Row>
          )}
          {request.session && (
            <Row label="Scheduled session">
              <div className="text-ink">
                {formatShortDateTime(timezone, request.session.starts_at)} –{" "}
                {formatShortDateTime(timezone, request.session.ends_at)}
              </div>
              <div className="text-xs text-muted">
                {[request.session.instructor_name, request.session.room_name]
                  .filter(Boolean)
                  .join(" · ") || "—"}
              </div>
              <Link
                href={`/admin/schedule/pt/${request.session.id}`}
                className="tap-area mt-1 inline-block text-xs text-accent hover:underline"
              >
                Open session
              </Link>
            </Row>
          )}
          {request.schedule_note && (
            <Row label="Note to the member (time changed)">
              <p className="whitespace-pre-line break-words">{request.schedule_note}</p>
            </Row>
          )}
          {request.cancel_note && (
            <Row label="Reason for cancelling">
              <p className="whitespace-pre-line break-words">{request.cancel_note}</p>
            </Row>
          )}
        </dl>
        {request.status === "pending" && (
          <div className="mt-6 flex flex-wrap gap-2">
            <Button onClick={onSchedule}>Schedule</Button>
            <Button variant="ghost" onClick={onCancel}>
              Cancel request
            </Button>
          </div>
        )}
        {request.status === "scheduled" && (
          <div className="mt-6 space-y-3">
            {request.resolved_at && (
              <div className="rounded-md bg-paper p-3 text-xs text-muted">
                Scheduled on {formatShortDateTime(timezone, request.resolved_at)}.
              </div>
            )}
            {cancelOffer === "started" ? (
              <div className="rounded-md bg-paper p-3 text-xs text-muted">
                This session has started, so it can no longer be cancelled.
              </div>
            ) : (
              <Button variant="ghost" onClick={onCancel}>
                {cancelOffer === "cancel_session" ? "Cancel session" : "Cancel request"}
              </Button>
            )}
          </div>
        )}
        {(request.status === "cancelled_before_scheduled" ||
          request.status === "cancelled_after_scheduled" ||
          request.status === "attended") &&
          request.resolved_at && (
            <div className="mt-6 rounded-md bg-paper p-3 text-xs text-muted">
              {ptStatusLabel(request)} on {formatShortDateTime(timezone, request.resolved_at)}.
            </div>
          )}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs uppercase tracking-wider text-muted">{label}</dt>
      <dd className="text-ink">{children}</dd>
    </div>
  );
}
