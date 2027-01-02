"use client";

import { Children, useEffect, useId, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { Input } from "./input";
import { SelectMenu, type SelectMenuOption } from "./select-menu";

/**
 * What narrows a list, in one row over it: a search, then its selects. On a
 * phone the selects wait behind one button, which says how many are on; a lone
 * one is simply shown. How many rows are left, and the way back to all of them,
 * go under it (`ListCount`).
 */
export function FilterBar({
  search,
  children,
  on,
}: {
  search?: ReactNode;
  /** `FilterSelect`s. */
  children?: ReactNode;
  /** How many of the selects are narrowing the list. */
  on: number;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const lone = Children.count(children) === 1;
  return (
    <div className="flex flex-wrap items-center gap-2 md:gap-2.5">
      {search && <div className="min-w-0 flex-1 basis-32 md:max-w-xs md:basis-52">{search}</div>}
      {lone && children}
      {children && !lone && (
        <>
          <Button
            type="button"
            variant="secondary"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen((o) => !o)}
            // As tall as the search it stands beside.
            className={cn("h-11 md:hidden", on > 0 && "border-accent text-accent")}
          >
            {on > 0 ? `Filters (${on})` : "Filters"}
          </Button>
          <div id={id} className={cn("w-full grid-cols-1 gap-2 min-[300px]:grid-cols-2 md:contents", open ? "grid max-md:has-[.filter-wide]:flex max-md:has-[.filter-wide]:flex-wrap max-md:has-[.filter-wide]:*:grow max-md:has-[.filter-wide]:*:basis-2/5" : "hidden")}>
            {children}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Under a `FilterBar`: what is listed, as facts side by side, and Clear filters
 * while anything narrows it. `busy` dims the facts while they are of the list before.
 */
export function ListCount({ children, onClear, busy = false }: { children?: ReactNode; onClear?: () => void; busy?: boolean }) {
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted max-md:-my-1 md:min-h-9">
      <p role="status" aria-busy={busy} className={cn("flex flex-wrap gap-x-5 gap-y-1 transition-opacity", busy && "opacity-60")}>
        {children}
      </p>
      {onClear && (
        <button
          type="button"
          onClick={onClear}
          className="press-area min-h-9 rounded font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Clear filters
        </button>
      )}
    </div>
  );
}

/** One filter. What it reads at rest says what it filters, so it needs no label over it. */
export function FilterSelect({
  label,
  value,
  onChange,
  options,
  rest = "",
  unlisted,
  search,
}: {
  /** For a screen reader. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectMenuOption[];
  /** The value that narrows nothing. */
  rest?: string;
  /** What it is set to where that is none of the options: an older address, a line of a summary. */
  unlisted?: string;
  /** A search box over the list. Left out, a long list has one; `false` shows the whole list, as tall as there is room for. */
  search?: boolean;
}) {
  const on = value !== rest;
  const option = options.find((o) => o.value === value);
  const said = option ? option.chosen : unlisted;
  return (
    <SelectMenu
      ariaLabel={label}
      value={value}
      onChange={onChange}
      options={options}
      typeToPick={false}
      search={search}
      // What it says is longer than half a phone: it has a row to itself, and whoever that leaves alone widens too.
      className={cn("md:w-auto", said && "filter-wide max-md:basis-full!")}
      triggerClassName={on ? "border-accent bg-accent/5 text-accent" : undefined}
      triggerContent={
        // Words made for this button say what the list does not, so they are not cut to the width of a name.
        <span className={cn("block truncate", !said && "md:max-w-44", on ? "font-semibold text-accent" : "font-medium text-ink")}>
          {said ?? option?.label ?? label}
        </span>
      }
    />
  );
}

/** Wait this long after the last keystroke before searching. */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * A search box that hands on what was typed once the typing stops or the box is
 * left, so a name is one search and not one a letter.
 */
export function SearchField({
  label,
  placeholder,
  value,
  onSearch,
}: {
  /** For a screen reader. */
  label: string;
  placeholder: string;
  value: string;
  onSearch: (q: string) => void;
}) {
  const [typed, setTyped] = useState(value);
  // Cleared or set from outside: what is being typed goes with it.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setTyped(value);
  }
  useEffect(() => {
    if (typed === value) return;
    const t = setTimeout(() => onSearch(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [typed, value, onSearch]);
  return (
    <Input
      type="search"
      aria-label={label}
      placeholder={placeholder}
      value={typed}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={() => typed !== value && onSearch(typed)}
    />
  );
}
