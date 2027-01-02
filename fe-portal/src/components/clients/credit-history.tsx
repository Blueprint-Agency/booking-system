"use client";
import { useEffect, useState } from "react";
import {
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  LIST_TOP,
  LoadFailure,
  NARROW,
  Pagination,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import { ApiError } from "@/lib/api";
import { movementLine, noMovementsText, type CreditHistory as History, type CreditMovement } from "@/lib/credit-history";
import { formatDate, formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

const NO_MOVEMENTS: CreditMovement[] = [];
const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_9.5rem_6.5rem_4rem_3rem]";

/**
 * A package's Credit history: every movement of its credits or sessions, newest
 * first, with the booking it was for, who did it and what was left after.
 *
 * `refreshKey` changes whenever the profile is read again, so a change made on
 * this page shows here at once.
 */
export function CreditHistory({ path, unit, refreshKey }: { path: string; unit: "credit" | "session"; refreshKey: unknown }) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { visible, pagination, top } = useSectionPaged(history?.movements ?? NO_MOVEMENTS);

  // Counts the presses of Try again. A retry goes through the effect too, so a
  // reply it has overtaken is never shown.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!api) return;
    let live = true;
    api
      .get<History>(path)
      .then((h) => {
        if (!live) return;
        setHistory(h);
        setError(null);
      })
      .catch((err) => live && setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error"));
    return () => {
      live = false;
    };
  }, [api, path, refreshKey, attempt]);

  if (error) {
    return (
      <LoadFailure
        what="the credit history"
        detail={error}
        onRetry={() => {
          setError(null);
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
  if (!history) return <ContentLoading label="Loading the credit history" className="min-h-40" />;
  const from = formatDate(timezone, history.history_from, "d MMM yyyy");
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      {history.movements.length === 0 ? (
        <EmptyState bare title={noMovementsText(history, unit, from)} />
      ) : (
        <DataTable label="Credit history">
          <TableHead columns={COLUMNS}>
            <ColumnHead>Change</ColumnHead>
            <ColumnHead>When</ColumnHead>
            <ColumnHead>By</ColumnHead>
            <ColumnHead end>{unit === "session" ? "Sessions" : "Credits"}</ColumnHead>
            <ColumnHead end>Left</ColumnHead>
          </TableHead>
          {visible.map((m) => {
            const line = movementLine(m, unit);
            const booking = m.booking
              ? [
                  m.booking.title ?? (m.booking.kind === "pt" ? "Private session" : "Booking"),
                  m.booking.starts_at && formatDateTime(timezone, m.booking.starts_at),
                ]
                  .filter(Boolean)
                  .join(", ")
              : null;
            const who = m.actor === "staff" ? (m.staff_name ?? "Staff") : m.actor === "member" ? "Member" : "System";
            const at = formatDateTime(timezone, m.at);
            return (
              <TableRow key={m.id} columns={COLUMNS} className="items-start">
                <Cell>
                  <p className="font-semibold">{line.label}</p>
                  {booking && <p className="text-xs text-muted">{booking}</p>}
                  {m.note && <p className="text-xs text-muted">{m.note}</p>}
                  <p className={cn(NARROW, "text-xs text-muted")}>
                    {who}, {at}
                  </p>
                </Cell>
                <Cell className={cn(WIDE, "text-muted")}>{at}</Cell>
                <Cell className={cn(WIDE, "text-muted")}>{who}</Cell>
                <Cell end className="font-semibold">
                  {line.amount ?? "0"}
                  {line.balance !== null && (
                    <p className={cn(NARROW, "text-xs font-normal text-muted")}>{line.balance} left</p>
                  )}
                </Cell>
                <Cell end className={WIDE}>
                  {line.balance ?? "–"}
                </Cell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
      <Pagination {...pagination} noun="movements" />
      <p className="border-t border-border px-gutter pt-2.5 text-xs text-muted @[640px]:px-6">History from {from}</p>
    </>
  );
}
