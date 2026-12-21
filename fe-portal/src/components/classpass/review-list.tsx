"use client";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button, LoadFailure, RadioGroup, Select } from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { ERROR_CODES } from "@/lib/error-codes";
import { formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { mappableLocations } from "@/lib/classpass";
import { displayName } from "@/lib/person-name";
import {
  bookClassPassReviewItem,
  canBook,
  createClassHref,
  dismissClassPassReviewItem,
  listClassesNear,
  mapClassPassReviewLocation,
  mappedSummary,
  reviewNextStep,
  reviewReasonLabel,
  reviewWhatLine,
  type ClassPassReviewItem,
} from "@/lib/classpass-review";
import type { ApiScheduleEntry } from "@/lib/use-schedule";

function refusal(err: unknown): string {
  const code = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : undefined;
  switch (code) {
    case ERROR_CODES.classpass_reservation_taken:
      return "This reservation is already booked.";
    case ERROR_CODES.already_booked:
      return "The member is already on that class.";
    case ERROR_CODES.classpass_client_deleted:
      return "This member was removed from the studio, so they can’t be booked.";
    case ERROR_CODES.classpass_review_resolved:
      return "Someone has already dealt with this one.";
    case ERROR_CODES.classpass_review_incomplete:
      return "The email didn’t say enough to book it. Dismiss it instead.";
    case ERROR_CODES.classpass_review_not_booking:
      return "This is a cancellation, not a booking. Cancel the booking on its class, then dismiss this.";
    case ERROR_CODES.classpass_review_not_found:
      return "That item no longer exists.";
    case ERROR_CODES.class_not_found:
      return "That class is gone or cancelled. Choose another.";
    case ERROR_CODES.classpass_mapping_exists:
      return "That ClassPass name is already mapped.";
    case ERROR_CODES.location_archived:
      return "That Location is archived. Choose a live one.";
    default:
      return err instanceof ApiError ? `That didn’t work (HTTP ${err.status}).` : "That didn’t work.";
  }
}

type Locations = { id: string; name: string; archivedAt: string | null }[];

/**
 * ClassPass review: every ClassPass email the importer couldn't place (or kept
 * while it was off), one row each, until an Admin books it into a class,
 * dismisses it, or maps its location, which imports every open item from that
 * location that now matches. The page loads the items; this lists and acts.
 */
export function ClassPassReview({
  api,
  items,
  loadError,
  locations,
  focusId,
  onReload,
  onChanged,
}: {
  api: Api;
  /** Null while loading. */
  items: ClassPassReviewItem[] | null;
  loadError: boolean;
  locations: Locations;
  /** The item a bell link (`?review=<id>`) named: scrolled to, with its details open. */
  focusId: string | null;
  onReload: () => void;
  /** Something was booked, closed or mapped: the list, mappings and counts are stale. */
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);

  async function run<T>(work: () => Promise<T>, done: (result: T) => string): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const result = await work();
      toast.success(done(result));
    } catch (err) {
      toast.error(refusal(err));
    } finally {
      onChanged();
      setBusy(false);
    }
  }

  const count = items?.length ?? 0;

  return (
    <section aria-labelledby="classpass-review-heading">
      <h2 id="classpass-review-heading" className="mb-3 text-base font-semibold text-ink">
        Needs review{count > 0 && <span className="ml-1.5 font-normal text-muted">{count}</span>}
      </h2>

      {loadError && !items ? (
        <LoadFailure what="the review list" variant="inline" onRetry={onReload} />
      ) : items === null ? (
        <div className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : items.length === 0 ? (
        <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-5 shadow-soft">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-sage" aria-hidden />
          <div className="text-sm">
            <p className="font-medium text-ink">Nothing to review</p>
            <p className="text-muted">ClassPass bookings are landing on your rosters by themselves.</p>
          </div>
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          {items.map((item) => (
            <ReviewRow
              key={item.id}
              api={api}
              item={item}
              locations={locations}
              focused={item.id === focusId}
              busy={busy}
              onBook={(classId) => run(() => bookClassPassReviewItem(api, item.id, classId), () => "Booked.")}
              onDismiss={() => run(() => dismissClassPassReviewItem(api, item.id), () => "Dismissed.")}
              onMap={(locationId) =>
                run(() => mapClassPassReviewLocation(api, item.id, locationId), (r) => mappedSummary(r.items))
              }
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function ReviewRow({
  api,
  item,
  locations,
  focused,
  busy,
  onBook,
  onDismiss,
  onMap,
}: {
  api: Api;
  item: ClassPassReviewItem;
  locations: Locations;
  focused: boolean;
  busy: boolean;
  onBook: (classId: string) => void;
  onDismiss: () => void;
  onMap: (locationId: string) => void;
}) {
  const timezone = useStudioZone();
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focused]);

  const [detailsOpen, setDetailsOpen] = useState<boolean | null>(null);
  const showDetails = detailsOpen ?? focused;
  const [classes, setClasses] = useState<ApiScheduleEntry[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [classId, setClassId] = useState<string | null>(null);
  const [locationId, setLocationId] = useState("");
  const options = useMemo(() => mappableLocations(locations), [locations]);
  const locationName = (id: string | null) => locations.find((l) => l.id === id)?.name;

  const { hint, primary } = reviewNextStep(item);
  const bookable = canBook(item);
  const createHref = primary === "create" ? createClassHref(item, timezone) : null;
  const memberName = item.member_name ? displayName(item.member_name) : null;
  const who = memberName ?? item.member_email ?? "Unknown member";
  const what = reviewWhatLine(item, (iso) => formatDateTime(timezone, iso));

  async function pickClass() {
    setPicking(true);
    setClasses(null);
    try {
      const found = await listClassesNear(api, item);
      setClasses(found);
      setClassId(found[0]?.id ?? null);
    } catch (err) {
      toast.error(refusal(err));
      setPicking(false);
    }
  }

  const bookButton = (variant: "primary" | "ghost", label = "Book into a class") => (
    <Button size="sm" variant={variant} disabled={busy} onClick={() => void pickClass()}>
      {label}
    </Button>
  );
  const dismissButton = (variant: "secondary" | "ghost") => (
    <Button size="sm" variant={variant} disabled={busy} onClick={onDismiss}>
      Dismiss
    </Button>
  );

  return (
    <li
      ref={rowRef}
      id={`classpass-review-${item.id}`}
      className={`scroll-mt-24 px-4 py-4 sm:px-5 ${focused ? "bg-accent/5" : ""}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <p className="truncate font-medium text-ink">{who}</p>
          {what && <p className="text-sm text-muted">{what}</p>}
        </div>
        <Badge tone={item.reason === "unparsed" || item.reason === "import_error" ? "error" : "warning"}>
          {item.kind === "cancellation" ? "Cancellation" : reviewReasonLabel(item.reason)}
        </Badge>
      </div>
      <p className="mt-2 text-sm text-ink">{hint}</p>

      {picking ? (
        <div className="mt-3 space-y-3">
          {classes === null ? (
            <span className="flex items-center gap-2 text-sm text-muted">
              <Loader2 className="h-4 w-4 animate-spin" /> Finding classes…
            </span>
          ) : classes.length === 0 ? (
            <p className="text-sm text-muted">No classes within a day of this booking.</p>
          ) : (
            <RadioGroup
              label={`Class to book ${who} into`}
              value={classId}
              onValueChange={setClassId}
              disabled={busy}
              options={classes.map((c) => ({
                value: c.id,
                label: [c.label, formatDateTime(timezone, c.starts_at), locationName(c.location_id)]
                  .filter(Boolean)
                  .join(" · "),
              }))}
            />
          )}
          <div className="flex flex-wrap gap-2">
            {classes && classes.length > 0 && (
              <Button size="sm" disabled={busy || !classId} onClick={() => classId && onBook(classId)}>
                Book {memberName ?? "member"}
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPicking(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {primary === "map" && (
            <>
              <Select
                aria-label={`Location for ${item.location_name}`}
                value={locationId}
                disabled={busy}
                onChange={(e) => setLocationId(e.target.value)}
                className="h-9 w-auto min-w-48 py-1 sm:h-8"
              >
                <option value="">Choose a location…</option>
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </Select>
              <Button size="sm" disabled={busy || !locationId} onClick={() => onMap(locationId)}>
                Map location
              </Button>
              {bookable && bookButton("ghost")}
              {dismissButton("ghost")}
            </>
          )}
          {primary === "create" && createHref && (
            <>
              <Link
                href={createHref}
                className="inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-lg bg-accent px-3 text-sm font-medium text-white hover:bg-accent-deep focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 sm:h-8"
              >
                Create class
              </Link>
              {bookButton("ghost", "Pick another class")}
              {dismissButton("ghost")}
            </>
          )}
          {primary === "book" && (
            <>
              {bookButton("primary")}
              {dismissButton("ghost")}
            </>
          )}
          {primary === "dismiss" && (
            <>
              {dismissButton("secondary")}
              {bookable && bookButton("ghost")}
            </>
          )}
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setDetailsOpen(!showDetails)}
            className="ml-auto inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-sm text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Details
            <ChevronDown
              aria-hidden
              className={`h-4 w-4 transition-transform motion-reduce:transition-none ${showDetails ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      )}

      {showDetails && <ReviewDetails item={item} />}
    </li>
  );
}

/** What the email said, and the email itself, for when the one-line hint isn't enough. */
function ReviewDetails({ item }: { item: ClassPassReviewItem }) {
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
