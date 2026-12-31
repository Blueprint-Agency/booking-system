"use client";

import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useApi } from "@/lib/api";
import { movementParts, noMovementsText, type CreditHistory } from "@/lib/credit-history";
import { cn } from "@/lib/utils";
import { formatExpiryDate } from "@/lib/studio-time";
import { useStudioZone } from "@/components/brand/brand-provider";

/**
 * "Credit history" on a package in My packages: where its credits (or
 * sessions) went — each booking that spent one, each cancel that returned or
 * kept it, an expiry, a studio adjustment — newest first, with what was left
 * after each. Read when opened, not with the page.
 */
export function CreditHistoryDisclosure({ packageId, unit }: { packageId: string; unit: "credit" | "session" }) {
  const tz = useStudioZone();
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<CreditHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const listId = useId();

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      setFailed(false);
      api
        .get<CreditHistory>(`/me/packages/${packageId}/credit-history`)
        .then(setHistory)
        .catch(() => setFailed(true));
    }
  };

  return (
    <div className="mt-3 border-t border-ink/5 pt-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={toggle}
        className="flex min-h-[44px] w-full items-center gap-2 text-left text-sm font-semibold text-ink"
      >
        <span className="flex-1">Credit history</span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      <div id={listId} hidden={!open}>
        {failed ? (
          <p className="pb-2 text-sm text-muted">Your credit history could not be loaded. Try again in a moment.</p>
        ) : !history ? (
          <p className="pb-2 text-sm text-muted">Loading…</p>
        ) : (
          <>
            {history.movements.length === 0 ? (
              <p className="pb-2 text-sm text-muted">
                {noMovementsText(history, formatExpiryDate(tz, history.history_from))}
              </p>
            ) : (
              <ul className="divide-y divide-ink/5">
                {history.movements.map((m) => {
                  const { label, amount, balance } = movementParts(m, unit);
                  const what = m.booking ? (m.booking.title ?? (m.booking.kind === "pt" ? "Private session" : "Booking")) : null;
                  return (
                    <li key={m.id} className="flex items-start justify-between gap-4 py-3">
                      <div className="min-w-0">
                        <p className="break-words text-sm font-medium text-ink">{what ?? label}</p>
                        {what && <p className="mt-0.5 break-words text-xs text-muted">{label}</p>}
                        <p className="mt-0.5 text-xs text-muted tabular-nums">{formatExpiryDate(tz, m.at)}</p>
                      </div>
                      <div className="shrink-0 text-right tabular-nums">
                        {amount && (
                          <p className={cn("text-sm font-semibold", amount.startsWith("+") ? "text-sage" : "text-ink")}>
                            {amount.replace("-", "\u2212")}
                          </p>
                        )}
                        {balance !== null && <p className="mt-0.5 text-xs text-muted">{balance} left</p>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="border-t border-ink/5 pb-1 pt-3 text-xs text-muted">History from {formatExpiryDate(tz, history.history_from)}</p>
          </>
        )}
      </div>
    </div>
  );
}
