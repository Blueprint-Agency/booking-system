"use client";
// Everything about one booking on the list, opened from the client's name: what
// its row has no room for, and the ways to their package, profile and history.

import type { ReactNode } from "react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Sheet } from "@/components/ui";
import { NONE, updatedHow, type AttendanceRow } from "@/lib/attendance-table";
import type { StaffRole } from "@/lib/class-seats";
import { expirationDate, paymentType, remainingText, telHref } from "@/lib/roster-package";
import { cn } from "@/lib/utils";

const ACTION =
  "inline-flex min-h-[44px] items-center rounded-sm font-semibold text-accent hover:text-accent-deep hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

export function ClientPanel({
  role,
  row,
  startsAt,
  status,
  onPackage,
  onHistory,
  onClose,
  children,
}: {
  role: StaffRole;
  row: AttendanceRow;
  startsAt: string;
  /** The row's own Status control. */
  status: ReactNode;
  /** Opens Change package, where this reader may change what paid. */
  onPackage?: () => void;
  onHistory: () => void;
  onClose: () => void;
  /** A refusal of what was just tried. */
  children?: ReactNode;
}) {
  const timezone = useStudioZone();
  const expiry = expirationDate(timezone, row.package);
  const { phone, email } = row.contact ?? {};
  return (
    <Sheet title={row.name} onClose={onClose} testId="client-panel">
      {children}
      <dl className="mt-1 text-[14px] text-ink">
        <Fact name="Status">
          <span className="-mr-2 inline-flex">{status}</span>
        </Fact>
        <Fact name="Package">
          {paymentType(row.source, row.package, row.covered_by)}
          {onPackage && (
            <button type="button" onClick={onPackage} aria-haspopup="dialog" aria-label="Change package" className={cn(ACTION, "ml-3")}>
              Change
            </button>
          )}
        </Fact>
        <Fact name="Left">{remainingText(row.package)}</Fact>
        <Fact name="Expires">
          <span className={cn(expiry.warn && "font-semibold text-error")}>{expiry.text}</span>
        </Fact>
        <Fact name="Booking code">{row.code}</Fact>
        <Fact name="Visits">{row.visits}</Fact>
        {/* An Instructor's response has no way to reach a client, and says nothing of it. */}
        {role === "admin" && (
          <>
            <Fact name="Phone">
              {phone ? (
                <a href={telHref(phone)} aria-label={`Call ${phone}`} className={ACTION}>
                  {phone}
                </a>
              ) : (
                NONE
              )}
            </Fact>
            <Fact name="Email">
              {email ? (
                <a href={`mailto:${email}`} title={email} className={ACTION}>
                  Send email
                </a>
              ) : (
                NONE
              )}
            </Fact>
          </>
        )}
        <Fact name="Updated">{updatedHow(timezone, row.change, startsAt)}</Fact>
        {/* Who cancelled, when, and where the credit went. */}
        {row.cancellation && <Fact name="Cancelled">{row.cancellation.outcome_line}</Fact>}
      </dl>
      <div className="mt-3 flex items-center justify-between gap-4 text-[14px]">
        {role === "admin" ? (
          // In a tab of its own, so the list keeps its place, and an edit not saved stays.
          <a
            href={`/admin/customers/${row.client_id}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Profile, opens in a new tab"
            className={ACTION}
          >
            Profile
          </a>
        ) : (
          <span />
        )}
        <button type="button" onClick={onHistory} aria-haspopup="dialog" className={ACTION}>
          History
        </button>
      </div>
    </Sheet>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex min-h-[48px] items-center justify-between gap-4 border-b border-border/70">
      <dt className="shrink-0 text-muted">{name}</dt>
      <dd className="min-w-0 break-words text-right tabular-nums">{children}</dd>
    </div>
  );
}
