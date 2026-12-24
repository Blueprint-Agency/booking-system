"use client";
import { useEffect, useRef } from "react";
import { ArrowLeft } from "lucide-react";
import { LoadFailure } from "@/components/ui";
import type { AttentionItem, AttentionLines } from "@/lib/attention";
import { ToDoRow, type RowActions } from "./attention-rows";

/**
 * What a To do row that stands for several opens into: each of them as a row of
 * its own, under the row's title and a way back. Opening it moves focus to
 * Back, since the row that was pressed is no longer there.
 */
export function AttentionLinesList({
  row,
  lines,
  failed,
  showLocation,
  onBack,
  onRetry,
  ...actions
}: {
  row: AttentionItem;
  lines: AttentionLines | null;
  failed: boolean;
  showLocation: boolean;
  onBack: () => void;
  onRetry: () => void;
} & RowActions) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);

  return (
    <section aria-label={row.title} data-testid="attention-lines">
      <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-border bg-card px-2">
        <button
          ref={back}
          type="button"
          onClick={onBack}
          aria-label="Back to To do"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <h3 className="min-w-0 break-words py-2 text-sm font-semibold text-ink">{row.title}</h3>
      </div>
      {failed && !lines ? (
        <LoadFailure what="this list" onRetry={onRetry} />
      ) : !lines ? (
        <p className="px-4 py-8 text-center text-sm text-muted">Loading…</p>
      ) : (
        <>
          <ul>
            {lines.items.map((item) => (
              <ToDoRow key={item.id} item={item} showLocation={showLocation} {...actions} />
            ))}
          </ul>
          {lines.count > lines.items.length && (
            <p className="px-4 py-3 text-xs text-muted">
              First {lines.items.length} of {lines.count}
            </p>
          )}
        </>
      )}
    </section>
  );
}
