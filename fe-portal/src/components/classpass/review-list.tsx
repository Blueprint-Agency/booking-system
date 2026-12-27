"use client";
import { Link } from "@/components/ui/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  LoadFailure,
  Pagination,
  RadioGroup,
  Select,
  Tabs,
  TabsList,
  TabsTrigger,
  usePaged,
} from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { withWantedFirst } from "@/lib/attention";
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
  restoreClassPassReviewItem,
  restoredSummary,
  reviewNextStep,
  reviewReasonLabel,
  reviewWhatLine,
  type ClassPassReviewItem,
} from "@/lib/classpass-review";
import type { ApiScheduleEntry } from "@/lib/use-schedule";
import { DismissedReview } from "./dismissed-list";
import { DetailsToggle, ReviewDetails } from "./review-details";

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
    case ERROR_CODES.classpass_review_not_dismissed:
      return "Someone has already restored this one.";
    case ERROR_CODES.classpass_review_cancelled:
      return "The member has cancelled this on ClassPass, so there’s nothing to restore.";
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
 * Dismissing can be undone from its toast, or later from the Dismissed list.
 */
export function ClassPassReview({
  api,
  items,
  loadError,
  locationId,
  locations,
  focusId,
  linkNo,
  onReload,
  onChanged,
}: {
  api: Api;
  /** Null while loading. */
  items: ClassPassReviewItem[] | null;
  loadError: boolean;
  /** The active location, whose items these are. */
  locationId: string | undefined;
  locations: Locations;
  /** The item a bell link (`?review=<id>`) named: scrolled to, with its details open. */
  focusId: string | null;
  /** Goes up with each bell link followed, the same one again too. */
  linkNo: number;
  onReload: () => void;
  /** Something was booked, closed or mapped: the list, mappings and counts are stale. */
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<"open" | "dismissed">("open");
  // A bell link names an open item, listed first: bring that list and page back, once per link.
  const [seenLink, setSeenLink] = useState(linkNo);
  if (seenLink !== linkNo) {
    setSeenLink(linkNo);
    setView("open");
  }
  const ordered = useMemo(() => withWantedFirst(items ?? [], focusId), [items, focusId]);
  const { visible, pagination } = usePaged(ordered, linkNo, { keepPage: true });

  async function run<T>(work: () => Promise<T>, done: (result: T) => string, undo?: () => void): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const result = await work();
      toast.success(done(result), undo && { action: { label: "Undo", onClick: undo } });
    } catch (err) {
      toast.error(refusal(err));
    } finally {
      onChanged();
      setBusy(false);
    }
  }

  const restore = (id: string) => void run(() => restoreClassPassReviewItem(api, id), restoredSummary);

  const count = items?.length ?? 0;

  return (
    <section aria-labelledby="classpass-review-heading">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 id="classpass-review-heading" className="text-base font-semibold text-ink">
          Needs review{count > 0 && <span className="ml-1.5 font-normal text-muted">{count}</span>}
        </h2>
        <Tabs value={view} onValueChange={(v) => setView(v as typeof view)}>
          <TabsList>
            <TabsTrigger value="open">To review</TabsTrigger>
            <TabsTrigger value="dismissed">Dismissed</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {view === "dismissed" ? (
        <DismissedReview api={api} locationId={locationId} revision={items} busy={busy} onRestore={restore} />
      ) : loadError && !items ? (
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
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          <ul className="divide-y divide-border">
            {visible.map((item) => (
              <ReviewRow
                key={item.id}
                api={api}
                item={item}
                locations={locations}
                focused={item.id === focusId}
                linkNo={linkNo}
                busy={busy}
                onBook={(classId) => run(() => bookClassPassReviewItem(api, item.id, classId), () => "Booked.")}
                onDismiss={() =>
                  run(
                    () => dismissClassPassReviewItem(api, item.id),
                    () => "Dismissed.",
                    () => restore(item.id),
                  )
                }
                onMap={(to) => run(() => mapClassPassReviewLocation(api, item.id, to), (r) => mappedSummary(r.items))}
              />
            ))}
          </ul>
          <Pagination {...pagination} noun="review items" />
        </div>
      )}
    </section>
  );
}

function ReviewRow({
  api,
  item,
  locations,
  focused,
  linkNo,
  busy,
  onBook,
  onDismiss,
  onMap,
}: {
  api: Api;
  item: ClassPassReviewItem;
  locations: Locations;
  focused: boolean;
  /** Scrolls to a focused row again when the link is followed again. */
  linkNo: number;
  busy: boolean;
  onBook: (classId: string) => void;
  onDismiss: () => void;
  onMap: (locationId: string) => void;
}) {
  const timezone = useStudioZone();
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focused, linkNo]);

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
          <DetailsToggle open={showDetails} onToggle={() => setDetailsOpen(!showDetails)} />
        </div>
      )}

      {showDetails && <ReviewDetails item={item} />}
    </li>
  );
}
