"use client";
import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge, LIST_TOP, Label,LoadFailure, Pagination, Select, useSectionPaged } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { movementLine, noMovementsText, type CreditHistory, type CreditMovement } from "@/lib/credit-history";
import { formatDate, formatDateTime } from "@/lib/formatters";
import { useStudioZone } from "@/components/brand/brand-provider";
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
  if (!pkg) return <p className="px-4 py-6 text-sm text-muted sm:px-5">No packages yet, so no credits have moved.</p>;

  // Two packs of one kind share a name, so each says when it was bought and
  // what is left on it.
  const describe = (p: PackageOption) =>
    [
      p.package_name,
      `bought ${formatDate(timezone, p.purchased_at, "d MMM yyyy")}`,
      p.credits_or_sessions_remaining === null ? "unlimited" : `${p.credits_or_sessions_remaining} left`,
    ].join(" · ");

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-4 py-3 sm:px-5">
        {packages.length === 1 ? (
          <p className="break-words text-sm text-muted">{describe(pkg)}</p>
        ) : (
          <>
            <Label htmlFor="credit-history-package">Package</Label>
            <Select
              id="credit-history-package"
              className="min-w-0 flex-1 basis-56 sm:max-w-md"
              value={pkg.id}
              onChange={(e) => onPackageChange(e.target.value)}
            >
              {packages.map((p) => (
                <option key={p.id} value={p.id}>
                  {describe(p)}
                </option>
              ))}
            </Select>
          </>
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
        className="py-6"
      />
    );
  }
  if (!history) {
    return (
      <div role="status" className="flex items-center justify-center gap-2 px-4 py-6 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading credit history…
      </div>
    );
  }
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      {history.movements.length === 0 ? (
        <p className="px-4 py-6 text-sm text-muted sm:px-5">
          {noMovementsText(history, unit, formatDate(timezone, history.history_from, "d MMM yyyy"))}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {visible.map((m) => {
            const line = movementLine(m, unit);
            const booking = m.booking
              ? [
                  m.booking.title ?? (m.booking.kind === "pt" ? "Private session" : "Booking"),
                  m.booking.starts_at && formatDateTime(timezone, m.booking.starts_at),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : null;
            const who = m.actor === "staff" ? (m.staff_name ?? "Staff") : m.actor === "member" ? "Member" : "System";
            return (
              <li key={m.id} className="flex items-start gap-3 px-4 py-3 sm:px-5">
                <div className="w-12 shrink-0">
                  {line.amount ? (
                    <Badge tone={line.amount.startsWith("+") ? "sage" : "neutral"}>{line.amount}</Badge>
                  ) : (
                    <Badge tone="neutral">0</Badge>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="break-words text-sm font-medium text-ink">{line.label}</div>
                  {booking && <div className="break-words text-xs text-muted">{booking}</div>}
                  {m.note && <div className="break-words text-xs text-muted">{m.note}</div>}
                  <div className="text-xs text-muted">
                    {who} · {formatDateTime(timezone, m.at)}
                  </div>
                </div>
                {line.balance !== null && (
                  <span className="shrink-0 text-xs tabular-nums text-muted">Balance {line.balance}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Pagination {...pagination} noun="movements" />
      <p className="border-t border-border px-4 py-2 text-xs text-muted sm:px-5">
        History from {formatDate(timezone, history.history_from, "d MMM yyyy")}
      </p>
    </>
  );
}
