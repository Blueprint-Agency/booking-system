"use client";
import { useRef } from "react";
import { Bell } from "lucide-react";
import { bellLabel, bubbleText, showsDot } from "@/lib/attention";
import { useAttention } from "./attention-provider";
import { AttentionPanel } from "./attention-panel";

/**
 * The bell in the top bar, at every width: a red bubble with the number of
 * things for this person to do (hidden at 0, "99+" past 99), and the panel it
 * opens. Unread news alone is a dot, so the number only ever means work. Both
 * counts are also its accessible name, so neither is visual-only.
 */
export function AttentionBell() {
  const { summary, total, unchecked, panelOpen, setPanelOpen } = useAttention();
  const button = useRef<HTMLButtonElement>(null);
  const text = bubbleText(total, unchecked);
  const unread = summary?.unread_updates ?? 0;

  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => setPanelOpen(!panelOpen)}
        aria-label={bellLabel(total, unread, unchecked)}
        aria-haspopup="dialog"
        aria-expanded={panelOpen}
        data-testid="attention-bell"
        className="relative inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:h-10 md:w-10"
      >
        <Bell className="h-6 w-6 md:h-5 md:w-5" aria-hidden="true" />
        {text && (
          <span
            data-testid="attention-bubble"
            aria-hidden="true"
            className={`absolute left-6 top-1 inline-flex min-h-[18px] min-w-[18px] items-center justify-center rounded-full px-[5px] text-label font-semibold tabular-nums ring-2 ring-card md:left-5 md:top-0.5 ${
              // Dark ink on the amber (about 6.8:1); white on the red (about 4.9:1).
              unchecked ? "bg-warning text-ink" : "bg-error text-white"
            }`}
          >
            {text}
          </span>
        )}
        {showsDot(total, unread, unchecked) && (
          <span
            data-testid="attention-dot"
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-card"
          />
        )}
      </button>
      {panelOpen && <AttentionPanel onClose={() => setPanelOpen(false)} returnFocusTo={button} />}
    </>
  );
}
