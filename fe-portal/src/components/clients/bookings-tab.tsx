"use client";
import { useStudioZone } from "@/components/brand/brand-provider";
import { DangerAction, DetailFooter } from "@/components/clients/detail-footer";
import { ROW_COLUMNS } from "@/components/clients/packages-tab";
import { StatusText } from "@/components/clients/status-text";
import {
  Cell,
  ColumnHead,
  DataTable,
  Dialog,
  EmptyState,
  FactRows,
  LIST_TOP,
  NARROW,
  Pagination,
  PRESSED,
  RowButton,
  RowChevron,
  Segments,
  TableCard,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import {
  atTime,
  bookingKey,
  bookingOutcome,
  bookingTitle,
  bookingWhen,
  isCancelled,
  keptCredit,
  paidWith,
  type AnyBooking,
} from "@/lib/customer-bookings";
import { bookingsShown, type BookingsShown, type Opened } from "@/lib/customer-page";
import type { ApiBooking, ApiProfile } from "@/lib/customer-profile";
import { cn } from "@/lib/utils";

/** The most the backend sends of History, of Cancelled and of payments. */
export const LISTED_AT_MOST = 50;
export const CUT_SHORT = "Older ones may not be listed.";

const COLUMNS: Record<BookingsShown, string> = {
  upcoming: `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,0.7fr)_minmax(0,1.2fr)_1rem]`,
  history: `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_6rem_1rem] @[900px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,0.7fr)_minmax(0,1.2fr)_6rem_1rem]`,
  cancelled: `${ROW_COLUMNS} @[640px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,0.8fr)_minmax(0,1.3fr)_1rem]`,
};
const EMPTY: Record<BookingsShown, string> = {
  upcoming: "Nothing booked.",
  history: "No past bookings.",
  cancelled: "No cancelled bookings.",
};

const titleOf = (b: AnyBooking) => (b.booking_id === null ? `${bookingTitle(b)} request` : bookingTitle(b));

/**
 * What the member has booked and what became of it, one of three lists at a time,
 * matching the member's own: Upcoming in full; History, what was held (the most
 * recent the backend sends; Account counts every one); Cancelled, every kind
 * from the moment it is cancelled, newest first.
 */
export function BookingsTab({
  profile,
  asked,
  onShow,
  onOpen,
}: {
  profile: ApiProfile;
  asked: BookingsShown | null;
  onShow: (shown: BookingsShown) => void;
  onOpen: (o: Opened) => void;
}) {
  const timezone = useStudioZone();
  const shown = bookingsShown(asked, profile);
  const lists: Record<BookingsShown, AnyBooking[]> = {
    upcoming: profile.upcoming_bookings,
    history: profile.past_bookings,
    cancelled: profile.cancelled_bookings,
  };
  const list = lists[shown];
  const { visible, pagination, top } = useSectionPaged(list, shown);
  const columns = COLUMNS[shown];
  return (
    <div className="space-y-3 pt-3 md:pt-4">
      <Segments
        label="Which bookings"
        value={shown}
        onChange={onShow}
        options={[
          { value: "upcoming", label: "Upcoming", count: lists.upcoming.length },
          { value: "history", label: "History", count: lists.history.length },
          { value: "cancelled", label: "Cancelled", count: lists.cancelled.length },
        ]}
      />
      {shown !== "upcoming" && list.length >= LISTED_AT_MOST && <p className="text-sm text-muted">{CUT_SHORT}</p>}
      <TableCard>
        <div ref={top} className={LIST_TOP} />
        {list.length === 0 ? (
          <EmptyState bare title={EMPTY[shown]} />
        ) : (
          <DataTable label="Bookings">
            <TableHead columns={columns}>
              <ColumnHead>Booking</ColumnHead>
              <ColumnHead>When</ColumnHead>
              {shown === "cancelled" ? (
                <>
                  <ColumnHead>Cancelled</ColumnHead>
                  <ColumnHead>Credit</ColumnHead>
                </>
              ) : (
                <>
                  <ColumnHead className={cn(shown === "history" && "hidden @[900px]:flex")}>Studio</ColumnHead>
                  <ColumnHead>Paid with</ColumnHead>
                </>
              )}
              {shown === "history" && <ColumnHead>Status</ColumnHead>}
              <RowChevron hidden />
            </TableHead>
            {visible.map((b) => {
              const cancelled = isCancelled(b) ? b : null;
              const kept = cancelled && keptCredit(cancelled) && "text-warning-ink";
              const paid = paidWith(b);
              return (
                <TableRow key={bookingKey(b)} columns={columns} className={PRESSED}>
                  <Cell className={cn(shown !== "history" && "max-md:col-span-2 @max-[640px]:col-span-2")}>
                    <RowButton onClick={() => onOpen({ kind: "booking", id: bookingKey(b) })}>{titleOf(b)}</RowButton>
                    <div className={cn(NARROW, "text-xs text-muted")}>
                      <p>{bookingWhen(timezone, b)}</p>
                      {cancelled ? <p className={cn(kept)}>{cancelled.outcome_line}</p> : paid && <p>{paid}</p>}
                    </div>
                  </Cell>
                  <Cell className={WIDE}>{bookingWhen(timezone, b)}</Cell>
                  {cancelled ? (
                    <>
                      <Cell className={WIDE}>
                        {cancelled.cancelled_at ? atTime(timezone, cancelled.cancelled_at, "d MMM, h:mma") : "–"}
                      </Cell>
                      <Cell className={cn(WIDE, kept)}>{cancelled.outcome_line}</Cell>
                    </>
                  ) : (
                    <>
                      <Cell className={shown === "history" ? "hidden @[900px]:block" : WIDE}>{b.location ?? "–"}</Cell>
                      <Cell className={WIDE}>{paid ?? "–"}</Cell>
                    </>
                  )}
                  {shown === "history" && (
                    <Cell className="text-right @[640px]:text-left">
                      <StatusText status={bookingOutcome(b as ApiBooking)} />
                    </Cell>
                  )}
                  <RowChevron />
                </TableRow>
              );
            })}
          </DataTable>
        )}
        <Pagination {...pagination} noun="bookings" />
      </TableCard>
    </div>
  );
}

/**
 * One booking in full. A cancellation reads as the front desk is asked about
 * it: where the credit went, when it was cancelled and by whom: the member, the
 * named staff member, or Automatic.
 */
export function BookingDialog({
  booking: b,
  upcoming,
  onCancelBooking,
  onClose,
}: {
  booking: AnyBooking;
  upcoming: boolean;
  /** Left out for a read-only viewer. */
  onCancelBooking?: (b: ApiBooking) => void;
  onClose: () => void;
}) {
  const timezone = useStudioZone();
  const cancelled = isCancelled(b) ? b : null;
  const paid = paidWith(b);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={titleOf(b)}>
      <FactRows
        rows={[
          { label: "When", value: bookingWhen(timezone, b) },
          b.instructor && { label: "Instructor", value: b.instructor },
          b.location && { label: "Studio", value: b.location },
          paid && { label: "Paid with", value: paid },
          !cancelled && !upcoming && { label: "Status", value: <StatusText status={bookingOutcome(b as ApiBooking)} /> },
          cancelled && {
            label: "Cancelled",
            value: [cancelled.cancelled_at && atTime(timezone, cancelled.cancelled_at, "d MMM yyyy, h:mma"), `by ${cancelled.who_line}`]
              .filter(Boolean)
              .join(", "),
          },
          cancelled && {
            label: "Credit",
            value: <span className={cn(keptCredit(cancelled) && "text-warning-ink")}>{cancelled.outcome_line}</span>,
          },
        ]}
      />
      <DetailFooter
        onClose={onClose}
        danger={
          onCancelBooking &&
          upcoming &&
          !cancelled &&
          b.cancel_preview && <DangerAction onClick={() => onCancelBooking(b as ApiBooking)}>Cancel booking…</DangerAction>
        }
      />
    </Dialog>
  );
}
