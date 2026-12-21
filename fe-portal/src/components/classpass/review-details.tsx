"use client";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import type { ClassPassReviewItem } from "@/lib/classpass-review";

/** The quiet button at the end of a review row that opens its `ReviewDetails`. */
export function DetailsToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="ml-auto inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-sm text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      Details
      <ChevronDown
        aria-hidden
        className={`h-4 w-4 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
      />
    </button>
  );
}

/** What the email said, and the email itself, for when the one-line hint isn't enough. */
export function ReviewDetails({ item }: { item: ClassPassReviewItem }) {
  const timezone = useStudioZone();
  const [emailOpen, setEmailOpen] = useState(false);
  const fields: [string, string | null][] = [
    ["Member email", item.member_email],
    ["ClassPass location", item.location_name],
    ["Reservation ID", item.reservation_id],
    ["Received", formatDateTime(timezone, item.received_at)],
  ];
  return (
    <div className="mt-3 rounded-lg bg-paper px-3 py-3 text-sm">
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
        {fields.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd className="break-all text-ink">{value ?? <span className="text-muted">Not in the email</span>}</dd>
          </div>
        ))}
      </dl>
      <button
        type="button"
        className="mt-2 text-sm text-accent underline-offset-2 hover:underline"
        onClick={() => setEmailOpen(!emailOpen)}
      >
        {emailOpen ? "Hide the email" : "Show the email"}
      </button>
      {emailOpen &&
        (item.html ? (
          // The email as it arrived, with its scripts and links disabled.
          <iframe
            title={`ClassPass email received ${formatDateTime(timezone, item.received_at)}`}
            sandbox=""
            srcDoc={item.html}
            className="mt-2 h-80 w-full rounded-md border border-border bg-white"
          />
        ) : (
          <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-card p-2 text-xs">
            {item.text ?? "(empty)"}
          </pre>
        ))}
    </div>
  );
}
