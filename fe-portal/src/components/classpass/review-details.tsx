"use client";
import { useState } from "react";
import { Facts } from "@/components/ui";
import { formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { reviewWhatLine, type ClassPassReviewItem } from "@/lib/classpass-review";

/** What a review item was for, in a table's cell: the class, then its time and place. */
export function ReviewWhat({ item }: { item: ClassPassReviewItem }) {
  const timezone = useStudioZone();
  const whereAndWhen = reviewWhatLine({ ...item, class_name: null }, (iso) => formatDateTime(timezone, iso));
  return (
    <>
      {item.class_name ?? (whereAndWhen ? null : "–")}
      {whereAndWhen && <p className="text-xs text-muted">{whereAndWhen}</p>}
    </>
  );
}

/** What the email said, and the email itself, for when the one-line hint isn't enough. */
export function ReviewDetails({ item }: { item: ClassPassReviewItem }) {
  const timezone = useStudioZone();
  const [emailOpen, setEmailOpen] = useState(false);
  const missing = "Not in the email";
  return (
    <>
      <Facts
        items={[
          ["Member email", item.member_email ?? missing],
          ["ClassPass location", item.location_name ?? missing],
          ["Reservation ID", item.reservation_id ?? missing],
          ["Received", formatDateTime(timezone, item.received_at)],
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
    </>
  );
}
