"use client";
// Who is coming to a workshop, on the Admin's workshop page and the
// Instructor's. Drawn as a class's roster is (`schedule/class-roster.tsx`),
// without check-in: workshops are not checked in.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { Avatar, Badge, LoadFailure } from "@/components/ui";
import { useWorkspace } from "@/lib/workspace-context";
import {
  attendeeLine,
  fetchWorkshopAttendees,
  paymentBadge,
  type WorkshopAttendee,
  type WorkshopAttendees,
} from "@/lib/workshop-attendees";

export function WorkshopAttendeeList({
  role,
  attending,
  attendees,
}: {
  role: "admin" | "instructor";
  attending: number;
  attendees: WorkshopAttendee[];
}) {
  return (
    <section className="rounded-xl border border-border bg-card p-4 shadow-soft sm:p-5">
      <h2 className="mb-3 text-base font-semibold text-ink">Attendees ({attending})</h2>
      {attendees.length === 0 ? (
        <p className="text-sm text-muted">No bookings yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {attendees.map((a) => {
            const badge = paymentBadge(a);
            return (
              <li key={a.client.id} className="flex items-center gap-3 py-2.5 text-sm">
                <Avatar name={a.client.name} src={a.client.photo_url} size={32} />
                <div className="min-w-0 flex-1">
                  {role === "admin" ? (
                    <Link href={`/admin/customers/${a.client.id}`} className="flex items-center wrap-anywhere text-ink hover:text-accent pointer-coarse:min-h-tap sm:block sm:truncate">
                      {a.client.name}
                    </Link>
                  ) : (
                    <span className="block break-words text-ink sm:truncate">{a.client.name}</span>
                  )}
                  <div className="break-words text-xs text-muted">{attendeeLine(a)}</div>
                </div>
                <Badge tone={badge.tone}>{badge.label}</Badge>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The Admin's, which reads itself: the workshop page is an edit form, and must open whether or not this does. */
export function AdminWorkshopAttendees({
  workshopId,
  onShown,
}: {
  workshopId: string;
  /** Called once the list, or its failure, has taken its place and moved what is below it. */
  onShown?: () => void;
}) {
  const { api } = useWorkspace();
  const [data, setData] = useState<WorkshopAttendees | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      setData(await fetchWorkshopAttendees(api, "admin", workshopId));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [api, workshopId]);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = failed || data !== null;
  useEffect(() => {
    if (shown) onShown?.();
  }, [shown, onShown]);

  if (failed) return <LoadFailure what="who is coming" onRetry={load} />;
  if (!data) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading attendees…
      </p>
    );
  }
  return <WorkshopAttendeeList role="admin" attending={data.attending} attendees={data.attendees} />;
}
