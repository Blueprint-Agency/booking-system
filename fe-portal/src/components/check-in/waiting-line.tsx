"use client";
import { Badge } from "@/components/ui";
import { Link } from "@/components/ui/link";
import type { CheckInAudience, CheckInSession } from "@/lib/check-in";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * Who is still waiting for a seat, in queue order, so the door can tell a
 * waitlisted member who turns up that they aren't booked yet. Giving them a
 * seat is the class page's Add to class, one tap away — offered only to staff
 * who may work the line (Manage rosters; an admin always may).
 */
export function WaitingLine({ audience, session }: { audience: CheckInAudience; session: CheckInSession }) {
  const { may } = useWorkspace();
  const line = session.waitlist ?? [];
  if (session.kind !== "class" || line.length === 0) return null;
  return (
    <div
      className="rounded-b-xl border-t border-border bg-paper/60 px-3.5 py-2"
      aria-label={`Waitlist for ${session.name}`}
      role="region"
      data-testid="check-in-waitlist"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h4 className="text-sm font-semibold text-warning-ink">Waitlist · {line.length} not booked yet</h4>
        {may("manage_rosters") && (
          <Link
            href={`/${audience}/schedule/class/${session.id}?tab=waitlist`}
            className="inline-flex min-h-[44px] items-center text-sm font-medium text-accent hover:underline lg:min-h-8"
          >
            Add to class on the class page
          </Link>
        )}
      </div>
      <ol>
        {line.map((w) => (
          <li key={w.entry_id} className="flex min-h-[44px] items-center gap-3 text-sm lg:min-h-9">
            <span className="w-6 shrink-0 text-right text-xs font-semibold tabular-nums text-muted">#{w.position}</span>
            {/* The admin desk opens a member's profile in a new tab, so the desk keeps its place. */}
            {audience === "admin" ? (
              <a
                href={`/admin/customers/${w.client_id}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${w.name}, opens their profile in a new tab`}
                data-testid="check-in-member-link"
                className="flex min-h-[44px] min-w-0 items-center rounded-md text-ink hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent lg:min-h-9"
              >
                <span className="truncate">{w.name}</span>
              </a>
            ) : (
              <span className="truncate text-ink">{w.name}</span>
            )}
            <Badge tone="warning" className="ml-auto">
              Waiting
            </Badge>
          </li>
        ))}
      </ol>
    </div>
  );
}
