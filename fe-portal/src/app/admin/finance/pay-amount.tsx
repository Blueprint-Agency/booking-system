"use client";

/**
 * The pay on one row of Report: the amount in a box, and what became of the last
 * edit under it.
 *
 * The box's state is the row's own (`lib/pay-box.ts`). Saving one row touches no
 * other, moves no focus and draws nothing again but itself, so amounts can be
 * typed down the list as fast as somebody can type them.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useWorkspace } from "@/lib/workspace-context";
import { useStudioZone } from "@/components/brand/brand-provider";
import {
  fetchPayHistory,
  financeErrorMessage,
  financeNeedsReload,
  payChangedTo,
  saveInstructorPay,
  type FinanceRow,
  type PayChange,
} from "@/lib/finance";
import { rowKey, signedSgd } from "@/lib/finance-view";
import { formatDateTime } from "@/lib/formatters";
import { useRead } from "@/lib/use-read";
import { cn } from "@/lib/utils";
import {
  asStored,
  broughtBack,
  commit,
  conflicted,
  failed,
  leftTyping,
  payPrefix,
  RESTING,
  saved,
  seenBy,
  shownAmount,
  typeInto,
  undo,
  undone,
  unsaved,
  type PayBox,
} from "@/lib/pay-box";

/** Every pay box, in the order the page shows them: Enter goes to the next. */
const PAY_BOX = "data-pay-box";

/** The box Enter goes to: with `onlyUnset`, the next that still needs an amount. */
function boxAfter(box: HTMLInputElement, onlyUnset: boolean): HTMLInputElement | undefined {
  const boxes = [...document.querySelectorAll<HTMLInputElement>(`[${PAY_BOX}]`)].filter((b) => b.getClientRects().length > 0);
  const after = boxes.slice(boxes.indexOf(box) + 1);
  return onlyUnset ? after.find((b) => b.value === "") : after[0];
}

export const LINK =
  "rounded font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

const amountText = (amount: number | null) => (amount === null ? "no amount" : signedSgd(amount));

/** What was typed in a box and not saved, by row: a row that leaves the page and comes back still has it. */
export type PayDrafts = Map<string, PayBox>;

export function PayAmount({
  row,
  what,
  drafts,
  onlyUnset,
  onStored,
  onGone,
}: {
  row: FinanceRow;
  /** The row in words, for the box's name: "Hatha, Anya, 10 Dec". */
  what: string;
  drafts: PayDrafts;
  onlyUnset: boolean;
  /** Another amount is stored now: this row's own save, or somebody else's found on the way. */
  onStored: (row: FinanceRow, amount: number | null) => void;
  /** The session, or this person's place on it, is no longer there. */
  onGone: (why: string) => void;
}) {
  const { api } = useWorkspace();
  const key = rowKey(row);
  const manual = row.pay_kind === "manual";
  const stored = row.pay_sgd;
  const [box, setBox] = useState<PayBox>(() => broughtBack(drafts.get(key) ?? RESTING, stored, { manual }));
  // Read by the handlers in place of the state: Enter commits and then moves
  // focus, and the blur that follows must find the save already begun.
  const now = useRef(box);
  const input = useRef<HTMLInputElement>(null);
  const statusId = useId();

  // Another amount stored under the box can settle what it says. Before the
  // browser paints, so that no handler finds the box as it was.
  const settled = asStored(box, stored, { manual });
  if (settled !== box) setBox(settled);
  useLayoutEffect(() => {
    const next = asStored(now.current, stored, { manual });
    if (next === now.current) return;
    now.current = next;
    drafts.delete(key);
  }, [box, stored, manual, drafts, key]);

  function put(next: PayBox) {
    now.current = next;
    if (unsaved(next)) drafts.set(key, next);
    else drafts.delete(key);
    setBox(next);
  }

  /** A save may fail after its row was left: on another tab, page or filter, nobody would see it say so. */
  function sayIfUnseen(why: string) {
    if (!input.current?.getClientRects().length) toast.error(`Pay for ${what} was not saved. ${why}`, { duration: 12000 });
  }

  // The row can go while somebody types in it: another list lands, and no blur is
  // heard from a box taken away. Half an amount is not saved as one: it is said,
  // and is in the box when the row is back.
  const shownNow = useRef({ what, stored, manual });
  useEffect(() => {
    shownNow.current = { what, stored, manual };
  });
  useEffect(() => {
    // Somebody else stored the very amount since: nothing is left to save.
    if (!unsaved(now.current)) drafts.delete(key);
    return () => {
      const { what, stored, manual } = shownNow.current;
      const left = leftTyping(now.current, stored, { manual });
      if (!left) return;
      drafts.set(key, left);
      toast.warning(`Pay for ${what} was not saved. You had typed ${left.text || "nothing"}.`, { duration: 12000 });
    };
  }, [drafts, key]);

  /** `seen` is the amount this one is put in place of: another stored by now is somebody else's, and is not written over. */
  async function store(amount: number | null, seen: number | null, typed: string, isUndo = false) {
    if (!api) return;
    try {
      await saveInstructorPay(api, row, amount, seen);
      put(isUndo ? { ...undone, after: amount } : saved(seen, amount));
      onStored(row, amount);
    } catch (err) {
      const theirs = payChangedTo(err);
      if (theirs !== undefined) {
        put(conflicted(typed, theirs));
        sayIfUnseen(`Someone else changed it to ${amountText(theirs)}.`);
        onStored(row, theirs);
        return;
      }
      const why = financeErrorMessage(err);
      put(failed(typed, why, seen));
      sayIfUnseen(why);
      if (financeNeedsReload(err)) onGone(why);
    }
  }

  /** Saves what is typed when it is an amount and a new one. False when it is no amount. */
  function leave(by: { again?: true; button?: true } = {}): boolean {
    const next = commit(now.current, stored, { manual, ...by });
    put(next.box);
    if (next.save) void store(next.save.amount, seenBy(next.box, stored), next.box.text ?? "");
    return next.box.status !== "invalid";
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Back to the stored amount, and the box is left with nothing to save.
    if (e.key === "Escape" && box.text !== null && box.status !== "saving") put(RESTING);
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    // Selected, as Tab would: the next digits typed are its amount, not added to it.
    if (leave({ again: true })) boxAfter(e.currentTarget, onlyUnset)?.select();
  }

  const undoSave = () => {
    const next = undo(now.current, stored);
    if (!next.save) return;
    put(next.box);
    void store(next.save.amount, seenBy(next.box, stored), next.box.text ?? "", true);
  };

  const status = (() => {
    switch (box.status) {
      case "saving":
        return <span className="text-muted">Saving…</span>;
      case "saved":
        return (
          <span className="text-sage">
            Saved{box.before != null && `, was ${signedSgd(box.before)}`}. <Act onClick={undoSave}>Undo</Act>
          </span>
        );
      case "undone":
        return <span className="text-sage">Change undone.</span>;
      case "invalid":
        return <span className="text-error">Not saved. {box.problem}</span>;
      case "failed":
        return (
          <span className="text-error">
            Not saved. {box.problem} <Act onClick={() => leave({ button: true })}>Try again</Act>
          </span>
        );
      case "conflict":
        return (
          <span className="text-error">
            Not saved. Someone else changed this to {amountText(stored)}. <Act onClick={() => put(RESTING)}>Keep theirs</Act>{" "}
            <Act onClick={() => leave({ button: true })}>Save mine</Act>
          </span>
        );
      default:
        return null;
    }
  })();

  const shown = shownAmount(box, stored);
  const prefix = payPrefix(shown);
  return (
    <div className="ml-auto w-36">
      <span className="relative block">
        <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">
          {prefix}
        </span>
        <input
          ref={input}
          {...{ [PAY_BOX]: "" }}
          type="text"
          // A phone's decimal keypad has no minus key, which a deduction needs.
          inputMode={manual ? undefined : "decimal"}
          autoComplete="off"
          placeholder="Amount"
          aria-label={`Pay for ${what}`}
          aria-describedby={statusId}
          aria-invalid={unsaved(box)}
          aria-busy={box.status === "saving"}
          // Not `disabled`, which would throw the focus away: read-only holds
          // the box while its save is on the way.
          readOnly={box.status === "saving"}
          value={shown}
          onChange={(e) => put(typeInto(e.target.value, seenBy(now.current, stored)))}
          onBlur={() => leave()}
          onKeyDown={onKeyDown}
          className={cn(
            "h-11 w-full rounded-lg border bg-card pr-3 text-right text-sm font-semibold tabular-nums text-ink placeholder:font-medium placeholder:text-warning-ink read-only:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-9",
            prefix.startsWith("Pay") ? "pl-16" : "pl-11",
            unsaved(box) ? "border-error bg-error/5" : row.unpriced && box.text === null ? "border-warning bg-warning/10" : "border-border",
          )}
        />
      </span>
      <span id={statusId} role="status" className={cn("block text-right text-xs", status && "mt-1")}>
        {status}
      </span>
    </div>
  );
}

const Act = ({ onClick, children }: { onClick: () => void; children: string }) => (
  <button type="button" className={cn(LINK, "tap-area")} onClick={onClick}>
    {children}
  </button>
);

/** Who changed this amount, when, from what and to what. */
export function PayHistory({ row }: { row: FinanceRow }) {
  const timezone = useStudioZone();
  // Read again when the amount moves under it.
  const { read, retry } = useRead<PayChange[]>(`pay-history:${rowKey(row)}:${row.pay_sgd}`, (api) => fetchPayHistory(api, row), {
    scope: "finance-pay-history",
  });
  if (read.status === "loading") return <p className="text-muted">Loading the changes…</p>;
  if (read.status === "failed") {
    return (
      <p>
        Couldn&apos;t load the changes.{" "}
        <button type="button" className={LINK} onClick={retry}>
          Try again
        </button>
      </p>
    );
  }
  if (read.data.length === 0) return <p>None</p>;
  return (
    <ul className="space-y-1">
      {read.data.map((c, i) => (
        <li key={`${c.at}:${i}`}>
          <span className="tabular-nums">
            {c.event === "added"
              ? `${row.pay_kind === "manual" ? "Added at" : "Scheduled with"} ${amountText(c.to_sgd)}`
              : `${capital(amountText(c.from_sgd))} to ${amountText(c.to_sgd)}`}
          </span>
          <span className="font-normal text-muted">
            , {formatDateTime(timezone, c.at)}, by {c.by ?? "platform support"}
          </span>
        </li>
      ))}
    </ul>
  );
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
