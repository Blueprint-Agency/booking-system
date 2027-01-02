"use client";
import { Link } from "@/components/ui/link";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  buttonStyles,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  FilterSelect,
  LoadFailure,
  namedOptions,
  NARROW,
  Pagination,
  PRESSED,
  RadioGroup,
  RowAction,
  RowActions,
  RowDetails,
  RowToggle,
  Section,
  SelectMenu,
  TableCard,
  TableHead,
  TableRow,
  usePaged,
  WIDE,
} from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { withWantedFirst } from "@/lib/attention";
import { ERROR_CODES } from "@/lib/error-codes";
import { formatShortDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { mappableLocations } from "@/lib/classpass";
import { displayName } from "@/lib/person-name";
import {
  bookClassPassReviewItem,
  createClassHref,
  dismissClassPassReviewItem,
  listClassesNear,
  mapClassPassReviewLocation,
  mappedSummary,
  restoreClassPassReviewItem,
  pickClassPlace,
  restoredSummary,
  reviewLocation,
  reviewNextStep,
  reviewReasonLabel,
  reviewWhatLine,
  type ClassPassReviewItem,
} from "@/lib/classpass-review";
import { useRowBusy } from "@/lib/use-busy";
import type { ApiScheduleEntry } from "@/lib/use-schedule";
import { cn } from "@/lib/utils";
import { CLASSPASS_COLUMNS, ClassCells, ClassHeads, UNDER_NAME } from "./class-columns";
import { DismissedReview } from "./dismissed-list";
import { ReviewDetails } from "./review-details";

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
  const { isBusy, run: runRow } = useRowBusy();
  const [view, setView] = useState<"open" | "dismissed">("open");
  // A bell link names an open item, listed first: bring that list and page back, once per link.
  const [seenLink, setSeenLink] = useState(linkNo);
  if (seenLink !== linkNo) {
    setSeenLink(linkNo);
    setView("open");
  }
  const ordered = useMemo(() => withWantedFirst(items ?? [], focusId), [items, focusId]);
  const { visible, pagination } = usePaged(ordered, linkNo, { keepPage: true });

  const run = <T,>(id: string, work: () => Promise<T>, done: (result: T) => string, undo?: () => void) =>
    runRow(id, async () => {
      try {
        const result = await work();
        toast.success(done(result), undo && { action: { label: "Undo", onClick: undo } });
      } catch (err) {
        toast.error(refusal(err));
      } finally {
        onChanged();
      }
    });

  const restore = (id: string) => void run(id, () => restoreClassPassReviewItem(api, id), restoredSummary);

  const count = items?.length ?? 0;

  return (
    <Section
      title="Needs review"
      aside={
        <>
          {count > 0 && <span className="text-sm tabular-nums text-muted">{count} to review</span>}
          <div className="max-md:w-36">
            <FilterSelect
              label="Which bookings"
              rest="open"
              value={view}
              onChange={(v) => setView(v as typeof view)}
              options={[
                { value: "open", label: "To review" },
                { value: "dismissed", label: "Dismissed" },
              ]}
            />
          </div>
        </>
      }
    >
      {view === "dismissed" && (
        <DismissedReview api={api} locationId={locationId} revision={items} isBusy={isBusy} onRestore={restore} />
      )}
      {/* Kept while Dismissed is looked at, with the class or location being picked. */}
      <div hidden={view !== "open"}>
        {loadError && !items ? (
          <TableCard>
            <LoadFailure what="the review list" onRetry={onReload} />
          </TableCard>
        ) : items === null ? (
          <ContentLoading label="Loading the review list" className="min-h-28" />
        ) : items.length === 0 ? (
          <EmptyState title="Nothing to review." />
        ) : (
          <TableCard>
            <DataTable label="Needs review">
              <TableHead columns={CLASSPASS_COLUMNS}>
                <ColumnHead>Customer</ColumnHead>
                <ClassHeads />
                <ColumnHead>Why it’s here</ColumnHead>
                <ActionsHead />
              </TableHead>
              {visible.map((item) => (
                <ReviewRow
                  key={item.id}
                  api={api}
                  item={item}
                  locations={locations}
                  focused={item.id === focusId}
                  linkNo={linkNo}
                  busy={isBusy(item.id)}
                  onBook={(classId) =>
                    void run(item.id, () => bookClassPassReviewItem(api, item.id, classId), () => "Booked.")
                  }
                  onDismiss={() =>
                    void run(
                      item.id,
                      () => dismissClassPassReviewItem(api, item.id),
                      () => "Dismissed.",
                      () => restore(item.id),
                    )
                  }
                  onMap={(to) =>
                    void run(item.id, () => mapClassPassReviewLocation(api, item.id, to), (r) => mappedSummary(r.items))
                  }
                />
              ))}
            </DataTable>
            <Pagination {...pagination} noun="review items" />
          </TableCard>
        )}
      </div>
    </Section>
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
  const rowId = `classpass-review-${item.id}`;
  const detailsId = `${rowId}-details`;
  const [opened, setOpened] = useState<boolean | null>(null);
  const open = opened ?? focused;
  // Followed again, a link opens the row it opened before.
  const [seenLink, setSeenLink] = useState(linkNo);
  if (seenLink !== linkNo) {
    setSeenLink(linkNo);
    if (focused) setOpened(true);
  }
  useEffect(() => {
    if (focused) document.getElementById(rowId)?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [focused, linkNo, rowId]);

  const [classes, setClasses] = useState<ApiScheduleEntry[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [classId, setClassId] = useState<string | null>(null);
  const [locationId, setLocationId] = useState("");
  const options = useMemo(() => mappableLocations(locations), [locations]);
  const locationName = (id: string | null) => locations.find((l) => l.id === id)?.name;

  const { hint, primary } = reviewNextStep(item);
  const pickPlace = pickClassPlace(item);
  // On the row and its details alike, so an opened one reads as one block.
  const tint = focused ? "bg-accent/5 hover:bg-accent/5" : undefined;
  const createHref = primary === "create" ? createClassHref(item, timezone) : null;
  const memberName = item.member_name ? displayName(item.member_name) : null;
  const who = memberName ?? item.member_email ?? "Unknown member";
  const what = reviewWhatLine(item, (iso) => formatShortDateTime(timezone, iso));
  const reason = item.kind === "cancellation" ? "Cancellation" : reviewReasonLabel(item.reason);

  // The picker takes the focus Pick class had, then its classes do once they
  // load; closed, it gives it back. Focus that has gone elsewhere stays there.
  const picker = useRef<HTMLDivElement>(null);
  const pickButton = useRef<HTMLButtonElement>(null);
  const giveBack = useRef(false);
  useEffect(() => {
    const box = picker.current;
    if (!picking) {
      if (giveBack.current) pickButton.current?.focus();
      giveBack.current = false;
    } else if (classes === null) {
      box?.focus();
    } else if (box?.contains(document.activeElement)) {
      // With no classes, Cancel is all there is.
      box.querySelector<HTMLElement>("input:checked, button:enabled")?.focus();
    }
  }, [picking, classes]);

  async function pickClass() {
    setOpened(true);
    if (picking) return;
    setPicking(true);
    setClasses(null);
    try {
      const found = await listClassesNear(api, item);
      setClasses(found);
      setClassId(found[0]?.id ?? null);
    } catch (err) {
      toast.error(refusal(err));
      closePicker();
    }
  }

  function closePicker() {
    giveBack.current = picker.current?.contains(document.activeElement) ?? false;
    setPicking(false);
  }

  const classPicker = picking && (
    <div
      ref={picker}
      tabIndex={-1}
      role="group"
      aria-label={`Pick a class for ${who}`}
      className="max-w-xl space-y-3 focus-visible:outline-none"
    >
      {classes === null ? (
        <ContentLoading label="Finding classes" className="min-h-16" />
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
            label: [c.label, formatShortDateTime(timezone, c.starts_at), locationName(c.location_id)]
              .filter(Boolean)
              .join(", "),
          }))}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {classes && classes.length > 0 && (
          <Button disabled={busy || !classId} onClick={() => classId && onBook(classId)}>
            Book {memberName ?? "member"}
          </Button>
        )}
        <Button variant="ghost" disabled={busy} onClick={closePicker}>
          Cancel
        </Button>
      </div>
    </div>
  );

  return (
    <Fragment>
      <TableRow
        id={rowId}
        columns={CLASSPASS_COLUMNS}
        className={cn(PRESSED, "scroll-mt-20", open && "bg-paper", tint)}
      >
        <Cell className="col-span-full @[640px]:col-span-1">
          <RowToggle open={open} onToggle={() => setOpened(!open)} controls={detailsId}>
            {who}
          </RowToggle>
          <div className={cn(NARROW, "pl-[22px] text-xs text-muted")}>
            {what && <p>{what}</p>}
            <p className="mt-1 text-sm text-ink">{reason}</p>
            <p>{hint}</p>
          </div>
        </Cell>
        <ClassCells
          name={item.class_name}
          when={item.starts_at && formatShortDateTime(timezone, item.starts_at)}
          where={reviewLocation(item)}
        />
        <Cell className={WIDE}>
          {reason}
          <p className="text-xs text-muted">{hint}</p>
        </Cell>
        <RowActions className={UNDER_NAME}>
          {primary === "map" && (
            <RowAction disabled={busy} onClick={() => setOpened(true)} aria-label={`Map the location of ${who}’s booking`}>
              Map location
            </RowAction>
          )}
          {createHref && (
            <Link href={createHref} className={cn(buttonStyles({ size: "sm", variant: "ghost" }), "text-accent")}>
              Create class
            </Link>
          )}
          {pickPlace === "row" && (
            // `RowAction`, with the ref that gives it focus back.
            <Button
              ref={pickButton}
              type="button"
              size="sm"
              variant="ghost"
              className="text-accent"
              disabled={busy}
              onClick={() => void pickClass()}
              aria-label={`Pick a class for ${who}`}
            >
              Pick class
            </Button>
          )}
          <RowAction disabled={busy} onClick={onDismiss} aria-label={`Dismiss ${who}’s booking`}>
            Dismiss
          </RowAction>
        </RowActions>
      </TableRow>

      {open && (
        <RowDetails id={detailsId} className={tint}>
          {primary === "map" && (
            <div className="flex flex-wrap items-center gap-2">
              <SelectMenu
                ariaLabel={`Location for ${item.location_name}`}
                value={locationId}
                disabled={busy}
                onChange={setLocationId}
                className="w-full max-w-64"
                placeholder="Choose a location…"
                options={namedOptions(options)}
              />
              <Button disabled={busy || !locationId} onClick={() => onMap(locationId)}>
                Map location
              </Button>
            </div>
          )}
          {pickPlace === "row" && classPicker}
          <ReviewDetails item={item} />
          {pickPlace === "details" &&
            (classPicker || (
              <Button
                ref={pickButton}
                variant="secondary"
                disabled={busy}
                onClick={() => void pickClass()}
                aria-label={`Pick a class for ${who}`}
              >
                Pick class
              </Button>
            ))}
        </RowDetails>
      )}
    </Fragment>
  );
}
