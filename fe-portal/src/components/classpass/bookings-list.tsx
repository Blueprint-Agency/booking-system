"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button, LoadFailure, Tabs, TabsList, TabsTrigger } from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDate, formatTime } from "@/lib/formatters";
import {
  bookingStatus,
  confirmClassPassBookings,
  groupByDay,
  isNew,
  listClassPassBookings,
  type ClassPassBooking,
  type ClassPassBookingRange,
} from "@/lib/classpass-bookings";

/**
 * The studio's ClassPass bookings, by day: upcoming (soonest first) or the
 * last week's. The import puts each straight on its roster; until an Admin
 * confirms it a booking is New, with Confirm beside it and Confirm all above.
 */
export function ClassPassBookings({
  api,
  revision,
  onNewCount,
  onConfirmed,
}: {
  api: Api;
  /** Bumped by the page when a review action may have added a booking. */
  revision: number;
  /** How many upcoming bookings are New, for the tab's count. */
  onNewCount: (n: number) => void;
  /** Something was confirmed: the sidebar badge is stale. */
  onConfirmed: () => void;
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
    listClassPassBookings(api, range).then(
      (found) => {
        if (cancelled) return;
        setRows(found);
        setFailed(false);
        if (range === "upcoming") onNewCount(found.filter((b) => isNew(b)).length);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, range, version, revision, onNewCount]);

  const fresh = (rows ?? []).filter((b) => isNew(b));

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
              onClick={() => void confirm(fresh.map((b) => b.booking_id), "all")}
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
          {groupByDay(rows, timezone, (iso) => formatDate(timezone, iso, "EEE d MMM")).map((group) => (
            <div key={group.day}>
              <h3 className="border-b border-border bg-paper px-4 py-1.5 text-xs font-medium text-muted sm:px-5">
                {group.label}
              </h3>
              <ul className="divide-y divide-border border-b border-border last:border-b-0">
                {group.rows.map((b) => (
                  <BookingRow
                    key={b.booking_id}
                    booking={b}
                    busy={busy}
                    onConfirm={() => void confirm([b.booking_id], b.booking_id)}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function BookingRow({
  booking: b,
  busy,
  onConfirm,
}: {
  booking: ClassPassBooking;
  busy: string | null;
  onConfirm: () => void;
}) {
  const timezone = useStudioZone();
  const status = bookingStatus(b);
  const fresh = isNew(b);
  const cancelled = b.state === "cancelled";
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5">
      <div className="min-w-0 flex-1">
        <Link
          href={`/admin/customers/${b.client.id}`}
          className={`block truncate font-medium hover:text-accent ${cancelled ? "text-muted line-through" : "text-ink"}`}
        >
          {b.client.name}
        </Link>
        <Link href={`/admin/schedule/class/${b.class.id}`} className="block truncate text-sm text-muted hover:text-ink">
          {formatTime(timezone, b.class.starts_at)} · {b.class.name}
          {b.class.location_name && ` · ${b.class.location_name}`}
        </Link>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {b.seat === "overbook" && !cancelled && <Badge tone="warning">Overbook seat</Badge>}
        {status.label !== "Confirmed" && <Badge tone={status.tone}>{status.label}</Badge>}
        {status.label === "Confirmed" && (
          <span
            className="inline-flex items-center gap-1 text-xs text-muted"
            title={b.confirmed_by ? `Confirmed by ${b.confirmed_by}` : undefined}
          >
            <Check aria-hidden className="h-3.5 w-3.5" /> Confirmed
          </span>
        )}
        {fresh && (
          <Button size="sm" disabled={busy !== null} onClick={onConfirm} aria-label={`Confirm ${b.client.name}’s booking`}>
            {busy === b.booking_id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Confirm"}
          </Button>
        )}
      </div>
    </li>
  );
}
