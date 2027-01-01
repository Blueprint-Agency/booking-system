"use client";
import { Link } from "@/components/ui/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  Dialog,
  DialogFooter,
  EmptyState,
  FilterSelect,
  LoadFailure,
  NARROW,
  Notice,
  Pagination,
  RowAction,
  RowActions,
  Section,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  usePaged,
  WIDE,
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
import { useBusy, useRowBusy } from "@/lib/use-busy";

const NO_ROWS: ClassPassBooking[] = [];
/** What Confirm all is busy as, beside each booking's own id. */
const ALL = "all";

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_8rem_10rem] @[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_12rem_10rem]";

/**
 * The location's ClassPass bookings, by day: upcoming (soonest first) or the
 * last week's. The page gives it a `key` per location, so a switch starts
 * afresh. The import puts each straight on its roster; until an Admin confirms
 * it a booking is New, with Confirm beside it and Confirm all above. A live
 * booking can be removed here (ClassPass still has to be told). A ClassPass
 * member put on a full class's waitlist is listed too, for reading only: staff
 * work the line on the class page.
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
  const { isBusy, run } = useRowBusy();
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

  /** One by its own id, or `ALL` of the new ones. */
  const confirm = (what: string, ids: string[]) =>
    void run(what, async () => {
      if (ids.length === 0) return;
      try {
        const n = await confirmClassPassBookings(api, ids);
        toast.success(n === 1 ? "Booking confirmed." : `${n} bookings confirmed.`);
        onConfirmed();
      } catch (err) {
        toast.error(err instanceof ApiError ? `That didn’t work (HTTP ${err.status}).` : "That didn’t work.");
      } finally {
        reload();
      }
    });

  return (
    <Section
      title="ClassPass bookings"
      aside={
        <>
          {range === "upcoming" && fresh.length > 0 && (
            <span className="text-sm tabular-nums text-muted">{fresh.length} new</span>
          )}
          {range === "upcoming" && fresh.length > 1 && (
            <Button variant="secondary" disabled={isBusy(ALL)} onClick={() => confirm(ALL, fresh)}>
              Confirm all {fresh.length}
            </Button>
          )}
          <div className="max-md:w-36">
            <FilterSelect
              label="Which days"
              rest="upcoming"
              value={range}
              onChange={(v) => {
                if (v === range) return;
                setRows(null);
                setFailed(false);
                setRange(v as ClassPassBookingRange);
              }}
              options={[
                { value: "upcoming", label: "Upcoming" },
                { value: "past", label: "Past week" },
              ]}
            />
          </div>
        </>
      }
    >
      {failed && rows && (
        <LoadFailure
          what="the ClassPass bookings"
          variant="inline"
          detail="Showing what loaded earlier."
          onRetry={reload}
          className="mb-4"
        />
      )}
      {rows === null ? (
        failed ? (
          <TableCard>
            <LoadFailure what="the ClassPass bookings" onRetry={reload} />
          </TableCard>
        ) : (
          <ContentLoading label="Loading the ClassPass bookings" className="min-h-28" />
        )
      ) : rows.length === 0 ? (
        <EmptyState
          title={range === "upcoming" ? "No upcoming ClassPass bookings." : "No ClassPass bookings in the last week."}
        />
      ) : (
        <TableCard>
          <DataTable label="ClassPass bookings">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Customer</ColumnHead>
              <ColumnHead>Class</ColumnHead>
              <ColumnHead>Status</ColumnHead>
              <ActionsHead />
            </TableHead>
            {groupByDay(visible, timezone, (iso) => formatDate(timezone, iso, "EEE d MMM")).map((group) => (
              <div key={group.day} role="rowgroup" aria-label={group.label}>
                <div role="row" className="border-t border-border/70 bg-paper px-4 py-1.5 text-xs font-medium text-muted @[640px]:px-6">
                  <span role="cell">{group.label}</span>
                </div>
                {group.rows.map((b) => (
                  <BookingRow
                    key={rowKey(b)}
                    booking={b}
                    busy={isBusy(ALL) || (b.booking_id !== null && isBusy(b.booking_id))}
                    onConfirm={() => b.booking_id && confirm(b.booking_id, [b.booking_id])}
                    onRemove={() => setRemoving(b)}
                  />
                ))}
              </div>
            ))}
          </DataTable>
          <Pagination {...pagination} noun="bookings" />
        </TableCard>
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
    </Section>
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
  const [busy, run] = useBusy();
  const [err, setErr] = useState<string | null>(null);
  if (!booking) return null;
  const copy = removeCopy(displayName(booking.client.name), booking.class.name);

  const remove = () =>
    void run(async () => {
      if (!booking.booking_id) return;
      setErr(null);
      try {
        await removeClassPassBooking(api, booking.booking_id);
        toast.success(`${displayName(booking.client.name)} removed.`);
        onRemoved();
      } catch (e) {
        setErr(staffCancelRefusal(e));
      }
    });

  const close = () => {
    setErr(null);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && close()} title={copy.title} busy={busy}>
      <p className="text-sm text-muted">{copy.body}</p>
      {err && (
        <Notice tone="red" className="mt-3">
          {err}
        </Notice>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close} disabled={busy}>
          Keep
        </Button>
        <Button type="button" variant="danger" onClick={remove} disabled={busy}>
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
  busy: boolean;
  onConfirm: () => void;
  onRemove: () => void;
}) {
  const timezone = useStudioZone();
  const { status, detail } = bookingStatus(b);
  const fresh = isNew(b);
  const ended = b.state === "cancelled" || (b.kind === "waitlist" && b.waitlist !== null && b.waitlist.status !== "waiting");
  const name = displayName(b.client.name);
  const whenAndWhere = [formatTime(timezone, b.class.starts_at), b.class.location_name].filter(Boolean).join(", ");
  const under = [b.seat === "overbook" && !ended && "Overbook seat", detail].filter(Boolean).join(", ");
  const removable = canRemove(b);
  // One over the other on a phone, so each is as tall as a thumb there, and neither takes the other's press.
  const stacked =
    "pointer-coarse:@max-[640px]:flex pointer-coarse:@max-[640px]:min-h-tap pointer-coarse:@max-[640px]:items-center @[640px]:tap-area";
  const classLink = (
    <Link
      href={`/admin/schedule/class/${b.class.id}`}
      className={`${stacked} rounded-sm hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:@max-[640px]:-my-2`}
    >
      {b.class.name}
    </Link>
  );
  return (
    <TableRow columns={COLUMNS}>
      <Cell>
        <Link
          href={`/admin/customers/${b.client.id}`}
          className={`${stacked} rounded-sm font-semibold text-ink hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:@max-[640px]:-mt-2.5`}
        >
          {name}
        </Link>
        <div className={`${NARROW} text-xs text-muted`}>
          {classLink}
          <p>{whenAndWhere}</p>
          {under && <p>{under}</p>}
        </div>
      </Cell>
      <Cell className={WIDE}>
        {classLink}
        <p className="text-xs text-muted">{whenAndWhere}</p>
      </Cell>
      <Cell>
        <StatusTag status={status} />
        {under && <p className={`${WIDE} mt-0.5 text-xs text-muted`}>{under}</p>}
      </Cell>
      {fresh || removable ? (
        <RowActions>
          {fresh && (
            <RowAction disabled={busy} onClick={onConfirm} aria-label={`Confirm ${name}’s booking`}>
              Confirm
            </RowAction>
          )}
          {removable && (
            <RowAction danger disabled={busy} onClick={onRemove} aria-label={`Remove ${name} from ${b.class.name}`}>
              Remove
            </RowAction>
          )}
        </RowActions>
      ) : (
        <Cell className={WIDE} />
      )}
    </TableRow>
  );
}
