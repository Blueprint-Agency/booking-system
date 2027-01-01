"use client";
import { Link } from "@/components/ui/link";
import { useCallback, useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Dialog,
  DialogFooter,
  LoadFailure,
  Pagination,
  Tabs,
  TabsList,
  TabsTrigger,
  usePaged,
} from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDate, formatTime } from "@/lib/formatters";
import { displayName } from "@/lib/person-name";
import { staffCancelRefusal } from "@/lib/staff-cancel";
import {
  bookingStatus,
  canRemove,
  confirmClassPassBookings,
  groupByDay,
  isNew,
  listClassPassBookings,
  newBookingIds,
  removeClassPassBooking,
  removeCopy,
  rowKey,
  type ClassPassBooking,
  type ClassPassBookingRange,
} from "@/lib/classpass-bookings";

const NO_ROWS: ClassPassBooking[] = [];

/**
 * The location's ClassPass bookings, by day: upcoming (soonest first) or the
 * last week's. The page gives it a `key` per location, so a switch starts afresh. The import puts each straight on its roster; until an Admin
 * confirms it a booking is New, with Confirm beside it and Confirm all above.
 * A live booking can be removed here (ClassPass still has to be told). A
 * ClassPass member put on a full class's waitlist is listed too, for reading
 * only: staff work the line on the class page.
 */
export function ClassPassBookings({
  api,
  locationId,
  revision,
  onNewCount,
  onConfirmed,
  onRemoved,
}: {
  api: Api;
  /** The active location: only bookings on its classes. */
  locationId: string | undefined;
  /** Bumped by the page when a review action may have added a booking. */
  revision: number;
  /** How many upcoming bookings are New, for the tab's count. */
  onNewCount: (n: number) => void;
  /** Something was confirmed: the sidebar badge is stale. */
  onConfirmed: () => void;
  /** A booking was removed: the page's status and the sidebar badge are stale. */
  onRemoved: () => void;
}) {
  const timezone = useStudioZone();
  const [range, setRange] = useState<ClassPassBookingRange>("upcoming");
  const [rows, setRows] = useState<ClassPassBooking[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | "all" | null>(null);
  const reload = useCallback(() => setVersion((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    listClassPassBookings(api, range, locationId).then(
      (found) => {
        if (cancelled) return;
        setRows(found);
        setFailed(false);
        if (range === "upcoming") onNewCount(newBookingIds(found).length);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, range, locationId, version, revision, onNewCount]);

  // Counted, and confirmed by Confirm all, across every page.
  const fresh = newBookingIds(rows ?? []);
  const { visible, pagination } = usePaged(rows ?? NO_ROWS, range, { keepPage: true });
  const [removing, setRemoving] = useState<ClassPassBooking | null>(null);

  async function confirm(ids: string[], key: string | "all") {
    if (busy || ids.length === 0) return;
    setBusy(key);
    try {
      const n = await confirmClassPassBookings(api, ids);
      toast.success(n === 1 ? "Booking confirmed." : `${n} bookings confirmed.`);
      onConfirmed();
    } catch (err) {
      toast.error(err instanceof ApiError ? `That didn’t work (HTTP ${err.status}).` : "That didn’t work.");
    } finally {
      reload();
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="classpass-bookings-heading">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 id="classpass-bookings-heading" className="text-base font-semibold text-ink">
          ClassPass bookings
          {range === "upcoming" && fresh.length > 0 && (
            <span className="ml-1.5 font-normal text-muted">{fresh.length} new</span>
          )}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {range === "upcoming" && fresh.length > 1 && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => void confirm(fresh, "all")}
            >
              {busy === "all" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Confirm all {fresh.length}
            </Button>
          )}
          <Tabs
            value={range}
            onValueChange={(v) => {
              setRows(null);
              setRange(v as ClassPassBookingRange);
            }}
          >
            <TabsList>
              <TabsTrigger value="upcoming">Upcoming</TabsTrigger>
              <TabsTrigger value="past">Past week</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </div>

      {failed && !rows ? (
        <LoadFailure what="the ClassPass bookings" variant="inline" onRetry={reload} />
      ) : rows === null ? (
        <div className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="rounded-xl border border-border bg-card px-4 py-5 text-sm text-muted shadow-soft">
          {range === "upcoming" ? "No upcoming ClassPass bookings." : "No ClassPass bookings in the last week."}
        </p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-soft">
          {groupByDay(visible, timezone, (iso) => formatDate(timezone, iso, "EEE d MMM")).map((group) => (
            <div key={group.day}>
              <h3 className="border-b border-border bg-paper px-4 py-1.5 text-xs font-medium text-muted sm:px-5">
                {group.label}
              </h3>
              <ul className="divide-y divide-border border-b border-border last:border-b-0">
                {group.rows.map((b) => (
                  <BookingRow
                    key={rowKey(b)}
                    booking={b}
                    busy={busy}
                    onConfirm={() => b.booking_id && void confirm([b.booking_id], b.booking_id)}
                    onRemove={() => setRemoving(b)}
                  />
                ))}
              </ul>
            </div>
          ))}
          <Pagination {...pagination} noun="bookings" />
        </div>
      )}
      <RemoveBookingDialog
        api={api}
        booking={removing}
        onClose={() => setRemoving(null)}
        onRemoved={() => {
          setRemoving(null);
          reload();
          onRemoved();
        }}
      />
    </section>
  );
}

/** Remove a ClassPass booking from its class, with the reminder that ClassPass still holds it. */
function RemoveBookingDialog({
  api,
  booking,
  onClose,
  onRemoved,
}: {
  api: Api;
  /** Open while set. */
  booking: ClassPassBooking | null;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!booking) return null;
  const copy = removeCopy(displayName(booking.client.name), booking.class.name);

  async function remove() {
    if (!booking?.booking_id || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await removeClassPassBooking(api, booking.booking_id);
      toast.success(`${displayName(booking.client.name)} removed.`);
      onRemoved();
    } catch (e) {
      setErr(staffCancelRefusal(e));
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    setErr(null);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && close()} title={copy.title} busy={busy}>
      <p className="text-sm text-muted">{copy.body}</p>
      {err && (
        <p role="alert" className="mt-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error">
          {err}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close} disabled={busy}>
          Keep
        </Button>
        <Button type="button" variant="danger" onClick={() => void remove()} disabled={busy}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {copy.confirm}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function BookingRow({
  booking: b,
  busy,
  onConfirm,
  onRemove,
}: {
  booking: ClassPassBooking;
  busy: string | null;
  onConfirm: () => void;
  onRemove: () => void;
}) {
  const timezone = useStudioZone();
  const status = bookingStatus(b);
  const fresh = isNew(b);
  const waitlisted = b.kind === "waitlist";
  const cancelled = b.state === "cancelled" || (waitlisted && b.waitlist !== null && b.waitlist.status !== "waiting");
  const name = displayName(b.client.name);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5">
      {/* A line of its own on a phone: beside the buttons it kept a third of the width. */}
      <div className="min-w-0 basis-full sm:flex-1 sm:basis-0">
        <Link
          href={`/admin/customers/${b.client.id}`}
          className={`flex items-center wrap-anywhere font-medium hover:text-accent pointer-coarse:min-h-tap sm:block sm:truncate ${cancelled ? "text-muted line-through" : "text-ink"}`}
        >
          {name}
        </Link>
        <Link
          href={`/admin/schedule/class/${b.class.id}`}
          className="block break-words text-sm text-muted hover:text-ink pointer-coarse:min-h-tap sm:truncate"
        >
          {formatTime(timezone, b.class.starts_at)} · {b.class.name}
          {b.class.location_name && ` · ${b.class.location_name}`}
        </Link>
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2 sm:shrink-0 sm:flex-nowrap">
        {b.seat === "overbook" && !cancelled && <Badge tone="warning">Overbook seat</Badge>}
        {status.detail && <span className="text-xs tabular-nums text-muted">{status.detail}</span>}
        {(waitlisted || status.label !== "Confirmed") && <Badge tone={status.tone}>{status.label}</Badge>}
        {!waitlisted && status.label === "Confirmed" && (
          <span
            className="inline-flex items-center gap-1 text-xs text-muted"
            title={b.confirmed_by ? `Confirmed by ${b.confirmed_by}` : undefined}
          >
            <Check aria-hidden className="h-3.5 w-3.5 shrink-0" /> Confirmed
            {/* No hover on a touch screen to read the tooltip with. */}
            {b.confirmed_by && <span className="hidden pointer-coarse:inline">by {b.confirmed_by}</span>}
          </span>
        )}
        {fresh && (
          <Button size="sm" disabled={busy !== null} onClick={onConfirm} aria-label={`Confirm ${name}’s booking`}>
            {busy === b.booking_id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Confirm"}
          </Button>
        )}
        {canRemove(b) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={onRemove}
            aria-label={`Remove ${name} from ${b.class.name}`}
          >
            Remove
          </Button>
        )}
      </div>
    </li>
  );
}
