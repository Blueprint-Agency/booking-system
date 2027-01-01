"use client";
// The line under a member on an attendance roster: the package that paid, what
// is left on it, when it ends and, for an admin, how to reach them. Shared by
// the class page (class-roster.tsx) and the check-in desk (check-in-desk.tsx).
//
// Columns where the roster is wide enough, the same on every row so the eye
// runs down them; stacked where it is not.

import { Mail, Phone } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import type { BookingSource } from "@/lib/class-seats";
import {
  rosterPackageCells,
  telHref,
  type RosterCell,
  type RosterContact,
  type RosterPackage,
} from "@/lib/roster-package";
import { cn } from "@/lib/utils";

const COLUMNS = {
  withContact: "@lg:grid-cols-[minmax(0,1.1fr)_7.25rem_9.5rem_minmax(0,1.3fr)]",
  packageOnly: "@lg:grid-cols-[minmax(0,22rem)_7.25rem_9.5rem]",
};

export function RosterMemberDetails({
  pkg,
  coveredBy,
  source,
  contact,
  className,
}: {
  /** Undefined from a server not yet redeployed: the row then says nothing of it. */
  pkg: RosterPackage | null | undefined;
  /** A private session's: the member whose package paid for this seat too. */
  coveredBy?: string | null;
  source: BookingSource | undefined;
  /** Absent on an instructor's read. */
  contact: RosterContact | undefined;
  className?: string;
}) {
  const timezone = useStudioZone();
  if (pkg === undefined) return null;
  const { name, remaining, expiry } = rosterPackageCells(timezone, source, pkg, coveredBy);
  return (
    <div className={cn("@container min-w-0 basis-full", className)} data-testid="roster-member-details">
      <div
        className={cn(
          "flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted @lg:grid @lg:items-start",
          contact ? COLUMNS.withContact : COLUMNS.packageOnly,
        )}
      >
        <span className={cn("min-w-0 basis-full break-words", pkg && "text-ink")}>{name}</span>
        <Cell cell={remaining} />
        <Cell cell={expiry} />
        {contact && <Contact contact={contact} />}
      </div>
    </div>
  );
}

/** Kept in the grid when empty, so the columns after it stay in line. */
function Cell({ cell }: { cell: RosterCell | null }) {
  if (!cell) return <span aria-hidden className="hidden @lg:block" />;
  return <span className={cn("tabular-nums", cell.warn && "font-medium text-warning-ink")}>{cell.text}</span>;
}

const CONTACT_LINK =
  "inline-flex min-h-[44px] min-w-0 max-w-full items-center gap-1.5 rounded-sm hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 @lg:pointer-fine:min-h-6";

function Contact({ contact: { phone, email } }: { contact: RosterContact }) {
  return (
    <div className="flex min-w-0 basis-full gap-x-4 @lg:flex-col @lg:items-start @lg:pointer-fine:-mt-1">
      {phone && (
        <a href={telHref(phone)} className={cn(CONTACT_LINK, "shrink-0")}>
          <Phone aria-hidden className="h-3.5 w-3.5 shrink-0" />
          <span className="whitespace-nowrap">{phone}</span>
        </a>
      )}
      {email && (
        <a href={`mailto:${email}`} title={email} className={CONTACT_LINK}>
          <Mail aria-hidden className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{email}</span>
        </a>
      )}
    </div>
  );
}
