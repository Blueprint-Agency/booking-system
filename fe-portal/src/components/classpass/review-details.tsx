"use client";
import { useState } from "react";
import { Facts } from "@/components/ui";
import { formatShortDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import type { ClassPassReviewItem } from "@/lib/classpass-review";

/** What the email said, and the email itself, for when the one-line hint isn't enough. */
export function ReviewDetails({ item }: { item: ClassPassReviewItem }) {
  const timezone = useStudioZone();
  const [emailOpen, setEmailOpen] = useState(false);
  const missing = "Not in the email";
  const received = formatShortDateTime(timezone, item.received_at);
  return (
    <>
      <Facts
        lines
        items={[
          ["Member email", item.member_email ?? missing],
          ["ClassPass location", item.location_name ?? missing],
          ["Reservation ID", item.reservation_id ?? missing],
          ["Received", received],
        ]}
      />
      <div>
        <button
          type="button"
          aria-expanded={emailOpen}
          className="rounded-sm text-sm font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => setEmailOpen(!emailOpen)}
        >
          {emailOpen ? "Hide the email" : "Show the email"}
        </button>
        {emailOpen &&
          (item.html ? (
            // The email as it arrived, with its scripts and links disabled.
            <iframe
              title={`ClassPass email received ${received}`}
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
    </>
  );
}
