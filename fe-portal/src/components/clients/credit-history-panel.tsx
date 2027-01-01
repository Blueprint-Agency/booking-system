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
  SelectMenu,
  TableHead,
  TableRow,
  useSectionPaged,
  WIDE,
} from "@/components/ui";
import { ApiError } from "@/lib/api";
import { movementLine, noMovementsText, type CreditHistory, type CreditMovement } from "@/lib/credit-history";
import { formatDate, formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-context";

interface PackageOption {
  id: string;
  kind: string;
  package_name: string;
  purchased_at: string;
  credits_or_sessions_remaining: number | null;
}

const NO_MOVEMENTS: CreditMovement[] = [];

/**
 * A package's Credit history on the member's profile: every movement of
 * its credits or sessions, newest first, with the booking it was for, who did
 * it and the balance after. One package at a time, picked from the member's;
 * the page holds the pick, so a package's own row can open its history.
 *
 * `refreshKey` changes whenever the profile is read again, so an adjustment
 * made on this page shows here at once.
 */
export function CreditHistoryPanel({
  clientId,
  packages,
  packageId,
  onPackageChange,
  refreshKey,
}: {
  clientId: string;
  packages: PackageOption[];
  /** Null, or one the member no longer has: the first is shown. */
  packageId: string | null;
  onPackageChange: (id: string) => void;
  refreshKey: unknown;
}) {
  const timezone = useStudioZone();
  // Kept from when the tab opened: an edit can reorder the packages, and the
  // history on screen must stay the one just adjusted.
  const [openedOn] = useState(packages[0]?.id);
  const pkg =
    packages.find((p) => p.id === packageId) ?? packages.find((p) => p.id === openedOn) ?? packages[0];
  if (!pkg) return <EmptyState bare title="No packages yet, so no credits have moved." />;

  // Two packs of one kind share a name, so each says when it was bought and
  // what is left on it.
  const detailOf = (p: PackageOption) =>
    [
      `Bought ${formatDate(timezone, p.purchased_at, "d MMM yyyy")}`,
      p.credits_or_sessions_remaining === null ? "unlimited" : `${p.credits_or_sessions_remaining} left`,
    ].join(", ");

  return (
    <>
      <div className="border-b border-border px-4 py-3 @[640px]:px-6">
        {packages.length === 1 ? (
          <>
            <p className="break-words text-sm font-semibold text-ink">{pkg.package_name}</p>
            <p className="text-xs text-muted">{detailOf(pkg)}</p>
          </>
        ) : (
          <SelectMenu
            ariaLabel="Package"
            value={pkg.id}
            onChange={onPackageChange}
            options={packages.map((p) => ({ value: p.id, label: p.package_name, detail: detailOf(p) }))}
          />
        )}
      </div>
      <Movements
        key={pkg.id}
        path={`/portal/admin/clients/${clientId}/packages/${pkg.id}/credit-history`}
        unit={pkg.kind === "pt" ? "session" : "credit"}
        refreshKey={refreshKey}
      />
    </>
  );
}

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_8.5rem_7rem_4rem_4rem]";

function Movements({ path, unit, refreshKey }: { path: string; unit: "credit" | "session"; refreshKey: unknown }) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [history, setHistory] = useState<CreditHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { visible, pagination, top } = useSectionPaged(history?.movements ?? NO_MOVEMENTS);

  // Counts the presses of Try again. A retry goes through the effect too, so a
  // reply it has overtaken is never shown.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!api) return;
    let live = true;
    api
      .get<CreditHistory>(path)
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
            <ColumnHead end>Balance</ColumnHead>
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
                    <p className={cn(NARROW, "text-xs font-normal text-muted")}>Balance {line.balance}</p>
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
      <p className="border-t border-border px-4 py-2.5 text-xs text-muted @[640px]:px-6">History from {from}</p>
    </>
  );
}
