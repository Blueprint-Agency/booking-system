"use client";
import type { RefObject } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { pageOf } from "@/lib/attendance-table";

const ARROW =
  "flex h-11 w-11 items-center md:h-9 md:w-9 justify-center rounded-lg text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent aria-disabled:cursor-default aria-disabled:opacity-30 aria-disabled:hover:bg-transparent";

/** "1–10 of 15" and the arrows either side, under a list of more than one page. */
export function Pager({
  shown,
  total,
  onPage,
  list,
}: {
  shown: ReturnType<typeof pageOf>;
  total: number;
  onPage: (page: number) => void;
  /** The list, brought back to its top on a new page when that has scrolled away. */
  list: RefObject<HTMLElement | null>;
}) {
  if (shown.pages < 2) return null;
  const { page, pages } = shown;
  // `aria-disabled`, not `disabled`: the arrow just pressed keeps the focus at the last page.
  const arrow = (to: number, label: string, Icon: typeof ChevronLeft) => {
    const off = to < 0 || to >= pages;
    return (
      <button
        type="button"
        aria-label={label}
        aria-disabled={off || undefined}
        onClick={() => {
          if (off) return;
          onPage(to);
          if ((list.current?.getBoundingClientRect().top ?? 0) < 0) list.current?.scrollIntoView({ block: "start", behavior: "instant" });
        }}
        className={ARROW}
      >
        <Icon aria-hidden className="h-5 w-5" />
      </button>
    );
  };
  return (
    <nav aria-label="Pages" className="flex items-center justify-center gap-2 border-t border-border px-4 py-2 @[640px]:justify-end" data-testid="client-pages">
      {arrow(page - 1, "Previous page", ChevronLeft)}
      <span role="status" className="text-xs tabular-nums text-muted">
        {shown.from}–{shown.to} of {total}
      </span>
      {arrow(page + 1, "Next page", ChevronRight)}
    </nav>
  );
}
