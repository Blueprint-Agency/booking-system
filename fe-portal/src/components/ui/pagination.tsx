"use client";
import { useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { SelectMenu } from "./select-menu";

/** The one set of page sizes every list in the portal offers. 100 is the ceiling. */
export const PAGE_SIZES = [25, 50, 75, 100] as const;
export const DEFAULT_PAGE_SIZE = 25;

/** For a list that is one section of a page, where 25 rows would bury the sections under it. */
export const SECTION_PAGE_SIZES = [10, 25, 50] as const;

export function isPageSize(n: number): boolean {
  return (PAGE_SIZES as readonly number[]).includes(n);
}

export interface PaginationProps {
  /** 1-based. */
  page: number;
  pageSize: number;
  /** Rows across every page. */
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  /** What the rows are, for the screen-reader labels — "customers", "payments". */
  noun?: string;
  /** The sizes on offer, smallest first. */
  pageSizes?: readonly number[];
  /** A request is in flight: the arrows wait for it. */
  loading?: boolean;
  className?: string;
}

/**
 * The footer every list shares: "26–50 of 212", a per-page picker, and
 * previous/next. Hidden while everything fits on one page at the smallest
 * size — there is nothing to page through and nothing to choose.
 */
export function Pagination({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
  noun = "rows",
  pageSizes = PAGE_SIZES,
  loading,
  className,
}: PaginationProps) {
  if (total <= pageSizes[0]) return null;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);
  return (
    <nav
      aria-label={`${noun[0].toUpperCase()}${noun.slice(1)} pages`}
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-4 py-2.5 text-xs text-muted sm:px-5",
        className,
      )}
    >
      <span className="tabular-nums" aria-live="polite">
        <span className="text-ink">
          {first.toLocaleString()}–{last.toLocaleString()}
        </span>{" "}
        of {total.toLocaleString()}
      </span>
      <div className="flex items-center gap-1.5">
        <span>Show</span>
        <SelectMenu
          value={String(pageSize)}
          onChange={(size) => onPageSizeChange(Number(size))}
          className="w-auto"
          size="sm"
          triggerClassName="px-2 tabular-nums sm:min-h-7"
          fitOptions
          ariaLabel={`${noun[0].toUpperCase()}${noun.slice(1)} per page`}
          options={pageSizes.map((n) => ({ value: String(n), label: String(n) }))}
        />
      </div>
      <div className="ml-auto flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="h-9 w-9 p-0 sm:h-7 sm:w-7"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(page - 1)}
          aria-label="Previous page"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <span className="min-w-[4.5rem] text-center tabular-nums">
          {page} / {pageCount}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="h-9 w-9 p-0 sm:h-7 sm:w-7"
          disabled={page >= pageCount || loading}
          onClick={() => onPageChange(page + 1)}
          aria-label="Next page"
        >
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
    </nav>
  );
}

/**
 * Page a list that is already in memory. Returns the slice to render and the
 * props for `<Pagination>`. Goes back to page one whenever the list's length
 * or `resetKey` changes — a filter that leaves two pages must not strand the
 * reader on page seven.
 *
 * `keepPage` is for a list worked through row by row, where each one dealt with
 * leaves it: only `resetKey` goes back to page one, so the next row down stays
 * in view (or the last page, once this one has emptied).
 *
 * `pageSizes` are the sizes on offer; the list starts at the smallest.
 */
export function usePaged<T>(
  items: readonly T[],
  resetKey?: unknown,
  { keepPage = false, pageSizes = PAGE_SIZES }: { keepPage?: boolean; pageSizes?: readonly number[] } = {},
) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(pageSizes[0]);
  const total = items.length;

  // Reset while rendering rather than in an effect, so the stale page never
  // paints first.
  const [seen, setSeen] = useState({ total, resetKey });
  if (seen.total !== total || !Object.is(seen.resetKey, resetKey)) {
    setSeen({ total, resetKey });
    if (!keepPage || !Object.is(seen.resetKey, resetKey)) setPage(1);
  }

  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pageCount);
  const visible = useMemo(
    () => items.slice((current - 1) * pageSize, current * pageSize),
    [items, current, pageSize],
  );

  return {
    visible,
    pagination: {
      page: current,
      pageSize,
      pageSizes,
      total,
      onPageChange: setPage,
      onPageSizeChange: (n: number) => {
        setPageSize(n);
        setPage(1);
      },
    } satisfies Omit<PaginationProps, "noun">,
  };
}

/** The class of the element `useSectionPaged`'s `top` goes on: its margin clears the sticky top bar. */
export const LIST_TOP = "scroll-mt-20";

/**
 * `usePaged` for a list that is one section of a longer page: ten rows to start
 * with, and the page kept when a row is dealt with. Put `top` on an empty
 * `LIST_TOP` element just above the list: turning a page brings it back into view when it has been
 * scrolled past, so a phone reads the new page from its first row.
 */
export function useSectionPaged<T>(items: readonly T[], resetKey?: unknown) {
  const top = useRef<HTMLDivElement>(null);
  const { visible, pagination } = usePaged(items, resetKey, { keepPage: true, pageSizes: SECTION_PAGE_SIZES });
  return {
    visible,
    top,
    pagination: {
      ...pagination,
      onPageChange: (page: number) => {
        pagination.onPageChange(page);
        top.current?.scrollIntoView({ block: "nearest" });
      },
    },
  };
}
