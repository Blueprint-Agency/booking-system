"use client";

/**
 * One session's pay, or one manual entry's: what it was for, the amount in a box,
 * and what became of the last edit.
 *
 * The box's state is the row's own (`lib/pay-box.ts`). Saving one row touches no
 * other, moves no focus and draws nothing again but itself, so amounts can be
 * typed down the list as fast as somebody can type them.
 */
import { useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import {
  FINANCE_TYPE_LABEL,
  fetchPayHistory,
  financeErrorMessage,
  financeNeedsReload,
  payChangedTo,
  saveInstructorPay,
  type FinanceRow,
  type PayChange,
} from "@/lib/finance";
import { rowKey, signedSgd } from "@/lib/finance-view";
import { formatDate, formatDateTime, formatTime } from "@/lib/formatters";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import {
  commit,
  conflicted,
  failed,
  RESTING,
  saved,
  shownAmount,
  typeInto,
  undone,
  unsaved,
  type PayBox,
} from "@/lib/pay-box";

/** Every pay box, in the order the page shows them: Enter goes to the next. */
const PAY_BOX = "data-pay-box";

export const payBoxId = (key: string) => `pay-${key}`;

/** The box Enter goes to: with `onlyUnset`, the next that still needs an amount. */
function boxAfter(box: HTMLInputElement, onlyUnset: boolean): HTMLInputElement | undefined {
  const boxes = [...document.querySelectorAll<HTMLInputElement>(`[${PAY_BOX}]`)].filter((b) => b.getClientRects().length > 0);
  const after = boxes.slice(boxes.indexOf(box) + 1);
  return onlyUnset ? after.find((b) => b.value === "") : after[0];
}

const LINK = "font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded";

const amountText = (amount: number | null) => (amount === null ? "no amount" : signedSgd(amount));

export function PayRow({
  row,
  edited,
  onlyUnset,
  onStored,
  onGone,
  onDelete,
}: {
  row: FinanceRow;
  /** Its amount has been changed before, so it has a history to open. */
  edited: boolean;
  onlyUnset: boolean;
  /** Another amount is stored now: this row's own save, or somebody else's found on the way. */
  onStored: (row: FinanceRow, amount: number | null) => void;
  /** The session, or this person's place on it, is no longer there. */
  onGone: (why: string) => void;
  onDelete: (row: FinanceRow) => Promise<void>;
}) {
  const { api } = useWorkspace();
  const timezone = useStudioZone();
  const [box, setBox] = useState<PayBox>(RESTING);
  const [showHistory, setShowHistory] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Read by the handlers in place of the state: Enter commits and then moves
  // focus, and the blur that follows must find the save already begun.
  const now = useRef(box);
  const statusId = useId();
  const historyId = useId();

  const manual = row.pay_kind === "manual";
  const stored = row.pay_sgd;
  const what = row.variant ?? FINANCE_TYPE_LABEL[row.type];
  const day = formatDate(timezone, row.occurred_at);

  function put(next: PayBox) {
    now.current = next;
    setBox(next);
  }

  async function store(amount: number | null, typed: string, isUndo = false) {
    if (!api) return;
    try {
      await saveInstructorPay(api, row, amount, stored);
      put(isUndo ? undone : saved(stored));
      onStored(row, amount);
    } catch (err) {
      const theirs = payChangedTo(err);
      if (theirs !== undefined) {
        put(conflicted(typed));
        onStored(row, theirs);
        return;
      }
      const why = financeErrorMessage(err);
      put(failed(typed, why));
      if (financeNeedsReload(err)) onGone(why);
    }
  }

  /** Saves what is typed when it is an amount and a new one. False when it is no amount. */
  function leave(again = false): boolean {
    const next = commit(now.current, stored, { manual, again });
    put(next.box);
    if (next.save) void store(next.save.amount, next.box.text ?? "");
    return next.box.status !== "invalid";
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Back to the stored amount, and the box is left with nothing to save.
    if (e.key === "Escape" && box.text !== null && box.status !== "saving") put(RESTING);
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    // Selected, as Tab would: the next digits typed are its amount, not added to it.
    if (leave(true)) boxAfter(e.currentTarget, onlyUnset)?.select();
  }

  const undo = () => {
    const before = box.before ?? null;
    put({ text: shownAmount(RESTING, before), status: "saving" });
    void store(before, shownAmount(RESTING, before), true);
  };

  const status = (() => {
    switch (box.status) {
      case "saving":
        return (
          <span className="inline-flex items-center gap-1.5 text-muted">
            <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> Saving
          </span>
        );
      case "saved":
        return (
          <span className="text-sage">
            Saved. {box.before != null && `Was ${signedSgd(box.before)}. `}
            <button type="button" className={LINK} onClick={undo}>
              Undo
            </button>
          </span>
        );
      case "undone":
        return <span className="text-sage">Change undone.</span>;
      case "invalid":
        return <span className="text-error">Not saved. {box.problem}</span>;
      case "failed":
        return (
          <span className="text-error">
            Not saved. {box.problem}{" "}
            <button type="button" className={LINK} onClick={() => leave(true)}>
              Try again
            </button>
          </span>
        );
      case "conflict":
        return (
          <span className="text-error">
            Not saved. Someone else changed this to {amountText(stored)}.{" "}
            <button type="button" className={LINK} onClick={() => put(RESTING)}>
              Keep theirs
            </button>{" "}
            <button type="button" className={cn(LINK, "ml-2")} onClick={() => leave(true)}>
              Save mine
            </button>
          </span>
        );
      default:
        return null;
    }
  })();

  return (
    <li data-unset={row.unpriced} className="grid grid-cols-[minmax(0,1fr)_9.5rem] items-center gap-x-3.5 gap-y-1 border-t border-border/60 px-4 py-2.5 @[760px]:grid-cols-[9.5rem_minmax(0,1fr)_minmax(0,20rem)_8.5rem] @[760px]:pl-12 @[760px]:pr-5">
      <span className="col-start-1 row-start-2 text-sm text-muted @[760px]:row-start-1">
        {day}
        {!manual && `, ${formatTime(timezone, row.occurred_at)}`}
      </span>
      <span className="col-span-2 row-start-1 min-w-0 @[760px]:col-span-1 @[760px]:col-start-2">
        <span className="block break-words text-sm font-semibold text-ink">{what}</span>
        <span className="block break-words text-sm text-muted">
          {[typeLabel(row), row.location_name].filter(Boolean).join(" · ")}
        </span>
      </span>
      <span className="col-span-2 row-start-3 text-right text-sm @[760px]:col-span-1 @[760px]:col-start-3 @[760px]:row-start-1">
        <span id={statusId} role="status">
          {status}
        </span>{" "}
        {(box.status === "idle" || showHistory) && (
          <>
            {edited && (
              <button
                type="button"
                className={LINK}
                aria-expanded={showHistory}
                aria-controls={historyId}
                aria-label={`${showHistory ? "Hide" : "See"} changes to the pay for ${what}, ${day}`}
                onClick={() => setShowHistory((s) => !s)}
              >
                {showHistory ? "Hide changes" : "Edited, see changes"}
              </button>
            )}{" "}
            {manual && row.editable && (
              <button
                type="button"
                disabled={deleting}
                aria-label={`Delete ${what}, ${day}`}
                className={cn(LINK, "disabled:opacity-50")}
                onClick={async () => {
                  setDeleting(true);
                  await onDelete(row);
                  setDeleting(false);
                }}
              >
                {deleting ? "Deleting…" : "Delete"}
              </button>
            )}
          </>
        )}
      </span>
      <span className="col-start-2 row-start-2 @[760px]:col-start-4 @[760px]:row-start-1">
        {row.editable ? (
          <span className="relative block">
            <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">
              S$
            </span>
            <input
              id={payBoxId(rowKey(row))}
              {...{ [PAY_BOX]: "" }}
              type="text"
              // A phone's decimal keypad has no minus key, which a deduction needs.
              inputMode={manual ? undefined : "decimal"}
              autoComplete="off"
              placeholder="Set pay"
              aria-label={`Pay for ${what}, ${row.user_name ?? "instructor"}, ${day}`}
              aria-describedby={statusId}
              aria-invalid={unsaved(box)}
              aria-busy={box.status === "saving"}
              // Not `disabled`, which would throw the focus away: read-only holds
              // the box while its save is on the way.
              readOnly={box.status === "saving"}
              value={shownAmount(box, stored)}
              onChange={(e) => put(typeInto(e.target.value))}
              onBlur={() => leave()}
              onKeyDown={onKeyDown}
              className={cn(
                "h-10 w-full rounded-lg border bg-card pl-9 pr-3 text-right text-base font-semibold tabular-nums text-ink placeholder:text-sm placeholder:font-semibold placeholder:text-warning-ink read-only:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                unsaved(box)
                  ? "border-error bg-error/5"
                  : row.unpriced && box.text === null
                    ? "border-warning/60 bg-warning/10"
                    : "border-border",
              )}
            />
          </span>
        ) : (
          <span className="block text-right text-base font-semibold tabular-nums text-ink">{amountText(stored)}</span>
        )}
      </span>
      <div id={historyId} hidden={!showHistory} className="col-span-full">
        {showHistory && <PayHistory row={row} />}
      </div>
    </li>
  );
}

function typeLabel(row: FinanceRow): string {
  if (row.type === "pt_session" && row.session_type) {
    return `PT Session, ${row.session_type === "2on1" ? "2-on-1" : "1-on-1"}`;
  }
  return row.pay_kind === "manual" ? "Manual entry" : FINANCE_TYPE_LABEL[row.type];
}

/** Who changed this amount, when, from what and to what. */
export function PayHistory({ row }: { row: FinanceRow }) {
  const timezone = useStudioZone();
  // Read again when the amount moves under it.
  const { read, retry } = useRead<PayChange[]>(`pay-history:${rowKey(row)}:${row.pay_sgd}`, (api) => fetchPayHistory(api, row), {
    scope: "finance-pay-history",
  });
  return (
    <div className="rounded-lg bg-paper px-4 py-2.5 text-sm text-ink">
      {read.status === "loading" ? (
        <span className="text-muted">Loading the changes…</span>
      ) : read.status === "failed" ? (
        <span>
          Couldn&apos;t load the changes.{" "}
          <button type="button" className={LINK} onClick={retry}>
            Try again
          </button>
        </span>
      ) : read.data.length === 0 ? (
        <span className="text-muted">No changes recorded.</span>
      ) : (
        <ul className="space-y-1">
          {read.data.map((c, i) => (
            <li key={`${c.at}:${i}`}>
              <span className="font-semibold tabular-nums">
                {c.event === "added"
                  ? `${row.pay_kind === "manual" ? "Added at" : "Scheduled with"} ${amountText(c.to_sgd)}`
                  : `${capital(amountText(c.from_sgd))} to ${amountText(c.to_sgd)}`}
              </span>{" "}
              <span className="text-muted">
                {formatDateTime(timezone, c.at)}, by {c.by ?? "platform support"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
