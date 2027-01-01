"use client";
import { useState } from "react";
import {
  ActionsHead,
  buttonStyles,
  Cell,
  ColumnHead,
  DataTable,
  EmptyState,
  FilterSelect,
  LIST_TOP,
  NARROW,
  Pagination,
  RowAction,
  RowActions,
  StatusTag,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ProcessedByLine, WANTED_ROW, type Processing } from "@/components/clients/profile-purchases";
import { Link } from "@/components/ui/link";
import { isWantedPurchase, withWantedFirst } from "@/lib/attention";
import { creditKept } from "@/lib/cancellations";
import { sourceBadge } from "@/lib/class-seats";
import type { ApiBooking, ApiCancelledBooking, ApiPayment } from "@/lib/customer-profile";
import { formatDate, formatSgd } from "@/lib/formatters";
import { paymentStatus } from "@/lib/refund-copy";
import type { StatusKey } from "@/lib/status";
import { cn } from "@/lib/utils";

/** A row of the Activity card over its table: what narrows it, how many, a note. */
const OVER_TABLE = "flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border px-4 py-3 text-sm text-muted @[640px]:px-6";

/** The most the backend sends of History, of Cancelled and of payments. */
const LISTED_AT_MOST = 50;
const CUT_SHORT = "Older ones may not be listed";

export const atTime = (timezone: string, iso: string, pattern: string) =>
  formatDate(timezone, iso, pattern).replace(/(AM|PM)/, (m) => m.toLowerCase());

export function bookingTitle(b: Pick<ApiBooking, "kind" | "session_type" | "tier_name" | "title">): string {
  if (b.kind === "pt") return b.session_type === "2on1" ? "Private session (2-on-1)" : "Private session";
  if (b.kind === "workshop") return b.tier_name ? `${b.title ?? "Workshop"}, ${b.tier_name}` : (b.title ?? "Workshop");
  return b.title ?? "Class";
}

/** "Vinyasa Flow on Tue 6 Oct, 7:00am" — the cancel dialog's line under its title. */
export function bookingWhat(timezone: string, b: ApiBooking): string {
  const when = b.starts_at ? ` on ${atTime(timezone, b.starts_at, "EEE d MMM, h:mma")}` : "";
  return `${bookingTitle(b)}${when}`;
}

/**
 * How a booking that has been held ended, in the words the front desk uses.
 * Cancellations have a list of their own.
 */
function bookingOutcome(b: ApiBooking): StatusKey {
  if (b.check_in_state === "attended") return "attended";
  if (b.state === "no_show" || b.check_in_state === "no_show") return "noShow";
  // In the past, still confirmed and never marked attended.
  return "notMarked";
}

type Stage = "upcoming" | "history" | "cancelled";

const BOOKING_COLUMNS: Record<Stage, string> = {
  upcoming: "@[640px]:grid-cols-[minmax(0,1fr)_7rem_8.5rem]",
  history: "@[640px]:grid-cols-[minmax(0,1fr)_7rem_7rem]",
  cancelled: "@[640px]:grid-cols-[minmax(0,1.2fr)_7rem_minmax(0,1fr)_minmax(0,1fr)]",
};

/**
 * What the member has booked and what became of it, one of three lists at a time,
 * matching the member's own: Upcoming in full; History, what was held (the
 * most recent the backend sends — the figures at the top of the page count
 * every one); Cancelled, every kind from the moment it is cancelled, newest
 * first, with who cancelled and where the credit went.
 */
export function BookingsPanel({
  upcoming,
  past,
  cancelled,
  onCancel,
}: {
  upcoming: ApiBooking[];
  past: ApiBooking[];
  cancelled: ApiCancelledBooking[];
  /** Absent for a read-only viewer. */
  onCancel?: (b: ApiBooking) => void;
}) {
  const [show, setShow] = useState<Stage>(
    upcoming.length > 0 || past.length === 0 ? "upcoming" : "history",
  );
  const list: (ApiBooking | ApiCancelledBooking)[] =
    show === "upcoming" ? upcoming : show === "history" ? past : cancelled;
  const { visible, pagination, top } = useSectionPaged(list, show);
  const empty = { upcoming: "Nothing booked.", history: "No past bookings.", cancelled: "No cancelled bookings." }[show];
  const columns = BOOKING_COLUMNS[show];
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      <div className={OVER_TABLE}>
        <FilterSelect
          label="Which bookings"
          rest="upcoming"
          value={show}
          onChange={(s) => setShow(s as Stage)}
          options={[
            { value: "upcoming", label: "Upcoming", trailing: String(upcoming.length) },
            { value: "history", label: "History", trailing: String(past.length) },
            { value: "cancelled", label: "Cancelled", trailing: String(cancelled.length) },
          ]}
        />
        <p role="status">
          {list.length === 1 ? "1 booking" : `${list.length} bookings`}
          {show !== "upcoming" && list.length >= LISTED_AT_MOST && `. ${CUT_SHORT}`}
        </p>
      </div>
      {list.length === 0 ? (
        <EmptyState bare title={empty} />
      ) : (
        <DataTable label="Bookings">
          <TableHead columns={columns}>
            <ColumnHead>Booking</ColumnHead>
            <ColumnHead>When</ColumnHead>
            {show === "upcoming" && <ActionsHead />}
            {show === "history" && <ColumnHead>Status</ColumnHead>}
            {show === "cancelled" && (
              <>
                <ColumnHead>Cancelled</ColumnHead>
                <ColumnHead>Credit</ColumnHead>
              </>
            )}
          </TableHead>
          {visible.map((b) =>
            "outcome" in b ? (
              <CancelledRow key={b.booking_id ?? b.pt_request_id} b={b} columns={columns} />
            ) : (
              <BookingRow key={b.booking_id} b={b} columns={columns} upcoming={show === "upcoming"} onCancel={onCancel} />
            ),
          )}
        </DataTable>
      )}
      <Pagination {...pagination} noun="bookings" />
    </>
  );
}

const detailOf = (b: ApiBooking | ApiCancelledBooking) =>
  [sourceBadge(b.source), b.instructor, b.location, b.package_name && `on ${b.package_name}`].filter(Boolean).join(", ");

function WhenCell({ startsAt }: { startsAt: string | null }) {
  const timezone = useStudioZone();
  return (
    <Cell className={cn(WIDE, "tabular-nums")}>
      {startsAt ? (
        <>
          {formatDate(timezone, startsAt, "d MMM yyyy")}
          <p className="text-xs text-muted">{atTime(timezone, startsAt, "EEE h:mma")}</p>
        </>
      ) : (
        // A request withdrawn or expired before it was ever scheduled.
        <span className="text-muted">Not scheduled</span>
      )}
    </Cell>
  );
}

function BookingRow({
  b,
  columns,
  upcoming,
  onCancel,
}: {
  b: ApiBooking;
  columns: string;
  upcoming: boolean;
  /** Offered only on an upcoming booking the backend says can be cancelled. */
  onCancel?: (b: ApiBooking) => void;
}) {
  const timezone = useStudioZone();
  const detail = detailOf(b);
  return (
    <TableRow columns={columns} className="items-start">
      <Cell>
        <p className="font-semibold">{bookingTitle(b)}</p>
        <p className={cn(NARROW, "text-xs text-muted")}>
          {b.starts_at ? atTime(timezone, b.starts_at, "EEE d MMM yyyy, h:mma") : "Not scheduled"}
        </p>
        {detail && <p className="text-xs text-muted">{detail}</p>}
      </Cell>
      <WhenCell startsAt={b.starts_at} />
      {!upcoming && (
        <Cell>
          <StatusTag status={bookingOutcome(b)} />
        </Cell>
      )}
      {onCancel && upcoming && b.cancel_preview && (
        <RowActions>
          <RowAction danger aria-label={`Cancel booking: ${bookingWhat(timezone, b)}`} onClick={() => onCancel(b)}>
            Cancel booking
          </RowAction>
        </RowActions>
      )}
    </TableRow>
  );
}

/**
 * A cancellation as the front desk is asked about it: what and when it
 * was, where the credit went, when it was cancelled and by whom — the member,
 * the named staff member, or Automatic. Nothing here can be checked in or
 * cancelled again.
 */
function CancelledRow({ b, columns }: { b: ApiCancelledBooking; columns: string }) {
  const timezone = useStudioZone();
  const request = b.booking_id === null;
  const title = request ? `${bookingTitle(b)} request` : bookingTitle(b);
  const detail = detailOf(b);
  const at = b.cancelled_at && atTime(timezone, b.cancelled_at, "d MMM, h:mma");
  const kept = creditKept(b) ? "text-warning-ink" : undefined;
  return (
    <TableRow columns={columns} className="items-start">
      <Cell className="col-span-full @[640px]:col-span-1">
        <p className="font-semibold">{title}</p>
        <p className={cn(NARROW, "text-xs text-muted")}>
          {b.starts_at ? atTime(timezone, b.starts_at, "EEE d MMM yyyy, h:mma") : "Not scheduled"}
        </p>
        {detail && <p className="text-xs text-muted">{detail}</p>}
        <div className={cn(NARROW, "text-xs text-muted")}>
          <p>{["Cancelled", at, `by ${b.who_line}`].filter(Boolean).join(" ")}</p>
          <p className={kept}>{b.outcome_line}</p>
        </div>
      </Cell>
      <WhenCell startsAt={b.starts_at} />
      <Cell className={WIDE}>
        {at ?? "–"}
        <p className="text-xs text-muted">by {b.who_line}</p>
      </Cell>
      <Cell className={cn(WIDE, kept)}>{b.outcome_line}</Cell>
    </TableRow>
  );
}

const PAYMENT_COLUMNS =
  "@[640px]:gap-x-3 @[640px]:grid-cols-[minmax(0,1fr)_5.5rem_9.25rem_9.75rem] @[900px]:gap-x-4 @[900px]:grid-cols-[minmax(0,1fr)_7rem_7rem_9.5rem_11rem]";

/**
 * Money paid here, online or taken by the studio itself. Packages that carry no
 * payment — a gift, or one brought over from another system — show what was
 * paid on their own row above, so this list being empty is not "never paid".
 */
export function PaymentsPanel({
  payments,
  processing,
  wanted,
  onRefund,
}: {
  payments: ApiPayment[];
  processing: Processing;
  wanted: string | null;
  /** Null for staff who may not refund. */
  onRefund: ((p: ApiPayment) => void) | null;
}) {
  const timezone = useStudioZone();
  const day = (iso: string) => formatDate(timezone, iso, "d MMM yyyy");
  const { visible, pagination, top } = useSectionPaged(
    withWantedFirst(payments, wanted, (p) => p.sale_refund?.purchase_id ?? null),
  );
  if (payments.length === 0) {
    return <EmptyState bare title="No payments. Imported and gifted packages are under Packages and memberships." />;
  }
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      {payments.length >= LISTED_AT_MOST && <p className={OVER_TABLE}>{CUT_SHORT}</p>}
      <DataTable label="Payments">
        <TableHead columns={PAYMENT_COLUMNS}>
          <ColumnHead>Item</ColumnHead>
          <ColumnHead className="hidden @[900px]:flex">Date</ColumnHead>
          <ColumnHead end>Amount</ColumnHead>
          <ColumnHead>Status</ColumnHead>
          <ActionsHead />
        </TableHead>
        {visible.map((p) => {
          const status = <StatusTag status={paymentStatus(p)} />;
          const amount = formatSgd(Number(p.amount_sgd), { cents: true });
          return (
            <TableRow
              key={p.id}
              id={p.sale_refund ? `purchase-${p.sale_refund.purchase_id}` : undefined}
              columns={PAYMENT_COLUMNS}
              className={cn("items-start", isWantedPurchase(p.sale_refund?.purchase_id ?? null, wanted) && WANTED_ROW)}
            >
              <Cell>
                <p className="font-semibold">{p.item_name}</p>
                <p className="text-xs text-muted @[900px]:hidden">{day(p.created_at)}</p>
                {p.refunded_at && (
                  <p className="text-xs text-muted">
                    {p.gift ? "Taken back" : "Refunded"} {day(p.refunded_at)}
                  </p>
                )}
                {!p.refunded_at && p.part_refunded_sgd && (
                  <p className="text-xs text-muted">S${p.part_refunded_sgd} went back to them</p>
                )}
                <ProcessedByLine value={p.processed_by} what={p.item_name} processing={processing} />
              </Cell>
              <Cell className="hidden tabular-nums text-muted @[900px]:block">{day(p.created_at)}</Cell>
              <Cell end className="font-semibold">
                {amount}
                <div className={cn(NARROW, "mt-1 font-normal")}>{status}</div>
              </Cell>
              <Cell className={WIDE}>{status}</Cell>
              <RowActions>
                {onRefund && p.sale_refund && (
                  <RowAction danger onClick={() => onRefund(p)} aria-label={`${p.gift ? "Take back gift" : "Refund"} ${p.item_name}`}>
                    {p.gift ? "Take back gift" : "Refund"}
                  </RowAction>
                )}
                {p.receipt_id ? (
                  <Link
                    href={`/admin/receipts/${p.receipt_id}`}
                    aria-label={`Receipt for ${p.item_name}`}
                    className={cn(buttonStyles({ variant: "ghost", size: "sm" }), "text-accent")}
                  >
                    Receipt
                  </Link>
                ) : (
                  // No Receipt yet (a part-paid sale): the provider's
                  // record of this one charge is all there is.
                  p.receipt_url && (
                    <a
                      href={p.receipt_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Card receipt for ${p.item_name}`}
                      className={cn(buttonStyles({ variant: "ghost", size: "sm" }), "text-accent")}
                    >
                      Card receipt
                    </a>
                  )
                )}
              </RowActions>
            </TableRow>
          );
        })}
      </DataTable>
      <Pagination {...pagination} noun="payments" />
    </>
  );
}
