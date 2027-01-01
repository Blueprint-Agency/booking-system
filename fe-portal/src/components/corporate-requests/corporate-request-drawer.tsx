"use client";
import { useRef } from "react";
import { X } from "lucide-react";
import { Avatar, Badge, Button } from "@/components/ui";
import { formatDateTime, formatRelative } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useModalFocus } from "@/lib/use-modal-focus";
import type { CorporateRequest, CorporateRequestStatus } from "@/types";

const STATUS_LABEL: Record<CorporateRequestStatus, string> = {
  pending: "pending",
  scheduled: "scheduled",
  cancelled: "cancelled",
  attended: "attended",
};

const STATUS_TONE: Record<
  CorporateRequestStatus,
  "accent" | "sage" | "error"
> = {
  pending: "accent",
  scheduled: "sage",
  cancelled: "error",
  attended: "sage",
};

export function CorporateRequestDrawer({
  request,
  onSchedule,
  onCancel,
  onAttended,
  onClose,
  busy,
  error,
}: {
  request: CorporateRequest;
  onSchedule: () => void;
  onCancel: () => void;
  onAttended: () => void;
  onClose: () => void;
  busy?: boolean;
  /** Why the last action on this request was refused. */
  error?: string | null;
}) {
  const timezone = useStudioZone();
  const { client, package: pkg, session } = request;
  const panel = useRef<HTMLDivElement>(null);
  useModalFocus(panel, { onEscape: onClose });
  return (
    <div className="fixed inset-0 z-40 flex justify-end pr-[env(safe-area-inset-right)]">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={`Corporate request from ${client.name}`}
        tabIndex={-1}
        className="relative z-50 h-full w-full max-w-md overflow-y-auto overscroll-contain bg-card p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-xl outline-none sm:p-6"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-2 top-2 inline-flex items-center justify-center rounded-md p-2.5 text-muted hover:bg-paper hover:text-ink sm:right-3 sm:top-3"
          aria-label="Close"
        >
          <X className="h-4 w-4" />
        </button>
        <div className="mb-4 flex items-center gap-3 pr-10">
          <Avatar name={client.name} src={client.photo_url} size={40} />
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold text-ink">{client.name}</h2>
            <div className="text-xs text-muted">
              Submitted {formatRelative(request.createdAt)}
            </div>
          </div>
        </div>
        <dl className="space-y-3 border-y border-border py-4 text-sm">
          <Row label="Customer email">
            <span className="break-all">{client.email}</span>
          </Row>
          <Row label="Package">{pkg.name}</Row>
          {session && (
            <>
              <Row label="Scheduled for">
                {formatDateTime(timezone, session.startsAt)} – {formatDateTime(timezone, session.endsAt)}
              </Row>
              <Row label="Location">{session.locationName ?? "—"}</Row>
              <Row label="Instructor">{session.instructorName ?? "—"}</Row>
            </>
          )}
          {request.preferredLocation && (
            <Row label="Preferred location">
              <blockquote className="rounded-md border-l-2 border-border bg-paper p-2">
                {request.preferredLocation}
              </blockquote>
            </Row>
          )}
          {request.message && (
            <Row label="Notes">
              <blockquote className="whitespace-pre-line rounded-md border-l-2 border-border bg-paper p-2 italic">
                {request.message}
              </blockquote>
            </Row>
          )}
          <Row label="Status">
            <Badge tone={STATUS_TONE[request.status]}>
              {STATUS_LABEL[request.status]}
            </Badge>
          </Row>
        </dl>
        {error && (
          <div role="alert" className="mt-6 rounded-lg border border-error/30 bg-error/5 p-3 text-xs text-error">
            {error}
          </div>
        )}
        {request.status === "pending" && (
          <div className="mt-6 flex flex-wrap gap-2">
            <Button onClick={onSchedule} disabled={busy}>
              Schedule
            </Button>
            <Button variant="ghost" onClick={onCancel} disabled={busy}>
              Cancel request
            </Button>
          </div>
        )}
        {request.status === "scheduled" && (
          <div className="mt-6 space-y-3">
            <div className="rounded-md bg-paper p-3 text-xs text-muted">
              {request.resolvedAt && (
                <>Scheduled on {formatDateTime(timezone, request.resolvedAt)}.</>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={onAttended} disabled={busy}>
                Mark attended
              </Button>
              <Button variant="ghost" onClick={onCancel} disabled={busy}>
                Cancel session
              </Button>
            </div>
          </div>
        )}
        {(request.status === "cancelled" || request.status === "attended") &&
          request.resolvedAt && (
            <div className="mt-6 rounded-md bg-paper p-3 text-xs text-muted">
              {STATUS_LABEL[request.status]} on{" "}
              {formatDateTime(timezone, request.resolvedAt)}.
            </div>
          )}
      </div>
    </div>
  );
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs uppercase tracking-wider text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-ink">{children}</dd>
    </div>
  );
}
