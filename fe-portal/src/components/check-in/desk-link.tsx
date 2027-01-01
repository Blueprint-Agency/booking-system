"use client";
import { Link } from "@/components/ui/link";
import { useStudioZone } from "@/components/brand/brand-provider";
import { deskHref, type CheckInAudience } from "@/lib/check-in";
import { localDay } from "@/lib/local-day";

/**
 * From a session's page to its roster on the check-in desk, on the day it is
 * held: the way back to a past session's attendance once the bell has dropped
 * it. Shown from the session's own day on; before that there is nobody to mark.
 */
export function DeskLink({
  role,
  session,
  startsAt,
  locationId,
}: {
  role: CheckInAudience;
  /** The desk's name for it: `class:<id>` or `pt:<id>`. */
  session: string;
  startsAt: string;
  /** The Admin desk shows one location at a time, so the link switches to the session's. */
  locationId: string | null;
}) {
  const timezone = useStudioZone();
  const date = localDay(timezone, startsAt);
  if (date > localDay(timezone)) return null;
  return (
    <Link
      href={deskHref(`/${role}/check-in`, { date, session, location: role === "admin" ? locationId : null })}
      className="inline-flex min-h-10 items-center text-xs font-medium text-accent hover:underline sm:min-h-0 pointer-coarse:min-h-tap"
      data-testid="open-in-check-in"
    >
      Open in check-in
    </Link>
  );
}
