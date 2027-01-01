"use client";
import { ScanLine } from "lucide-react";
import { Link } from "@/components/ui/link";
import { buttonStyles } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { deskHref, type CheckInAudience } from "@/lib/check-in";
import { localDay } from "@/lib/local-day";
import { cn } from "@/lib/utils";

/**
 * From a session's page to the Attendance page, with the session picked.
 * **Scan QR** on the session's own day, since a scan closes with it. **Open
 * attendance**, the list, once that day is over: the way back to a past
 * session once the bell has dropped it. A private session has both on its day,
 * its own page marking nobody. Before the day there is nobody to mark, and
 * nothing here.
 */
export function DeskLink({
  role,
  session,
  startsAt,
  locationId,
}: {
  role: CheckInAudience;
  /** The desk's name for it: `class:<id>` or `pt:<id>`. */
  session: `class:${string}` | `pt:${string}`;
  startsAt: string;
  /** The Admin desk shows one location at a time, so the link switches to the session's. */
  locationId: string | null;
}) {
  const timezone = useStudioZone();
  const date = localDay(timezone, startsAt);
  const today = localDay(timezone);
  if (date > today) return null;
  const href = (scan: boolean) =>
    deskHref(`/${role}/check-in`, { date, session, scan, location: role === "admin" ? locationId : null });
  const size = "h-[44px] font-semibold lg:h-10";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(date < today || session.startsWith("pt:")) && (
        <Link href={href(false)} className={cn(buttonStyles({ variant: "secondary" }), size)} data-testid="open-in-check-in">
          Open attendance
        </Link>
      )}
      {date === today && (
        <Link href={href(true)} className={cn(buttonStyles(), size)} data-testid="scan-qr">
          <ScanLine aria-hidden className="h-4 w-4" /> Scan QR
        </Link>
      )}
    </div>
  );
}
