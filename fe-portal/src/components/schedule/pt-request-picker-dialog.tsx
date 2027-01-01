"use client";
import { useState } from "react";
import { Button, ContentLoading, Dialog, LoadFailure, Pagination, usePaged } from "@/components/ui";
import { rowsOf } from "@/lib/failed-read";
import { useRead } from "@/lib/use-read";
import { useWorkspace } from "@/lib/workspace-context";
import {
  ScheduleFromRequestDialog,
  type SchedulableRequest,
} from "@/components/pt-requests/schedule-from-request-dialog";
import { ManualPtSessionDialog } from "@/components/schedule/manual-pt-session-dialog";
import { type ApiPtRequest, ptClassTypeName, ptSlotLabel } from "@/lib/pt-requests";
import { sessionTypeLabel } from "@/lib/pt-manual";
import { useStudioZone } from "@/components/brand/brand-provider";
import type { StaffRole } from "@/lib/class-seats";
import type { Slot } from "@/lib/schedule";

/** A pending request as the picker lists it: the Admin's queue row and the Instructor's both carry this. */
type PickerRequest = SchedulableRequest & Pick<ApiPtRequest, "class_type"> & { client: { name: string } };

/**
 * "+ PT Session" on a timetable: schedule a pending request at the slot picked,
 * or add a session agreed outside the app. An Instructor's queue is the
 * requests they may take (their own members and the unbound ones), and what
 * they schedule is theirs to run.
 */
export function PtRequestPickerDialog({
  role = "admin",
  slot,
  onClose,
  onScheduled,
}: {
  role?: StaffRole;
  /** Slot picked off the timetable grid, seeding the scheduling form. */
  slot?: Slot;
  onClose: () => void;
  onScheduled: () => void;
}) {
  const { activeLocation, accessibleLocations } = useWorkspace();
  const timezone = useStudioZone();
  const [picked, setPicked] = useState<PickerRequest | null>(null);
  /** Add manually: a session agreed outside the app, with no request behind it. */
  const [manual, setManual] = useState(false);

  // An Admin's are the active location's. An Instructor has no active location:
  // theirs are every location's, as on their PT Requests page, each named.
  const everywhere = role === "instructor";
  const namesLocation = everywhere && accessibleLocations.length > 1;
  const locationId = everywhere ? null : (activeLocation?.id ?? null);
  const enabled = everywhere || locationId !== null;
  // A failed read is "Couldn't load", never "No pending PT requests".
  const { read, retry } = useRead(
    `${role}:${locationId ?? ""}`,
    async (api): Promise<PickerRequest[]> => {
      if (everywhere) {
        // The instructor's queue takes no filters: it is already only pending.
        const res = await api.get<{ pt_requests: PickerRequest[] }>("/portal/instructor/pt-requests");
        return res.pt_requests ?? [];
      }
      const res = await api.get<{ pt_requests: ApiPtRequest[] }>("/portal/admin/pt-sessions", {
        status: "pending",
        location_id: locationId,
      });
      return res.pt_requests ?? [];
    },
    { enabled, scope: "pt-request-picker" },
  );
  // With no workspace there is nothing to ask for, so nothing is pending.
  const pending = rowsOf(read);
  const loading = enabled && read.status === "loading";
  const failed = read.status === "failed";

  const { visible, pagination } = usePaged(pending);

  if (manual) {
    return (
      <ManualPtSessionDialog
        role={role}
        slot={slot}
        onClose={() => setManual(false)}
        onCreated={onScheduled}
      />
    );
  }

  if (picked) {
    return (
      <ScheduleFromRequestDialog
        role={role}
        request={picked}
        slot={slot}
        onClose={() => setPicked(null)}
        onScheduled={onScheduled}
      />
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Add a PT session"
      dirty={false}
    >
      {loading ? (
        <ContentLoading label="Loading the pending PT requests" className="min-h-24" />
      ) : failed ? (
        <div className="space-y-3">
          <LoadFailure what="the pending PT requests" onRetry={retry} className="py-4" />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            <Button onClick={() => setManual(true)}>Add manually</Button>
          </div>
        </div>
      ) : pending.length === 0 ? (
        <div className="space-y-3">
          <p className="text-sm text-muted">
            No pending PT requests.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            <Button onClick={() => setManual(true)}>Add manually</Button>
          </div>
        </div>
      ) : (
        <div>
          <ul className="divide-y divide-border">
            {visible.map((r) => {
              const first = r.slots[0];
              const asked = [
                `${sessionTypeLabel(r.session_type)}, ${ptClassTypeName(r.class_type)}`,
                namesLocation && r.location.name,
              ];
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => setPicked(r)}
                    className="block w-full px-3 py-2.5 text-left hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                  >
                    <div className="break-words text-sm font-semibold text-ink">{r.client.name}</div>
                    <div className="text-xs text-muted">{asked.filter(Boolean).join(", ")}</div>
                    {first && <div className="text-xs text-muted">{ptSlotLabel(timezone, first)}</div>}
                  </button>
                </li>
              );
            })}
          </ul>
          <Pagination {...pagination} noun="requests" className="px-3 sm:px-3" />
          <div className="mt-3 flex justify-end border-t border-border pt-3">
            <Button variant="secondary" onClick={() => setManual(true)}>
              Add manually
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
