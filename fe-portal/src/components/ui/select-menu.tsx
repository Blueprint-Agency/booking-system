"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SelectMenuOption {
  value: string;
  label: string;
  /** A second, quieter line: what tells two options of one name apart. */
  detail?: string;
}

/**
 * A dropdown the portal draws itself, for options that need more than one line.
 * `Select` hands its list to the browser, which draws it in the OS's own type
 * and colours and at any width; use this where that reads badly.
 *
 * The combobox pattern: focus stays on the trigger, and the highlighted option
 * is `aria-activedescendant`. Arrow keys, Home/End, Enter/Space, Escape and
 * type-to-jump work as they do on a native select.
 */
export function SelectMenu({
  id,
  value,
  onChange,
  options,
  placeholder = "Select…",
  ariaLabel,
  disabled,
  className,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: SelectMenuOption[];
  placeholder?: string;
  /** For a select with no visible `<label>`. */
  ariaLabel?: string;
  disabled?: boolean;
  /** On the wrapper — width and layout. */
  className?: string;
}) {
  const autoId = useId();
  const baseId = id ?? autoId;
  const listId = `${baseId}-list`;
  const optionId = (i: number) => `${baseId}-opt-${i}`;

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [upward, setUpward] = useState(false);
  const typed = useRef({ text: "", at: 0 });

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null;

  const openList = useCallback(() => {
    if (disabled || options.length === 0) return;
    // Open upward when the list would run off the bottom of the viewport and
    // there is more room above.
    const rect = rootRef.current?.getBoundingClientRect();
    if (rect) {
      const below = window.innerHeight - rect.bottom;
      setUpward(below < 280 && rect.top > below);
    }
    setActive(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  }, [disabled, options.length, selectedIndex]);

  const choose = (i: number) => {
    const o = options[i];
    if (o && o.value !== value) onChange(o.value);
    setOpen(false);
  };

  // Close on a press anywhere outside.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  // Keep the highlighted option in view as the keyboard moves through a long list.
  useLayoutEffect(() => {
    if (!open || active < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`#${CSS.escape(optionId(active))}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, active]); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpTo = (key: string) => {
    const now = Date.now();
    const t = typed.current;
    t.text = now - t.at > 600 ? key : t.text + key;
    t.at = now;
    const q = t.text.toLowerCase();
    const from = open ? active : selectedIndex;
    // Search after the current option first, so pressing "T" twice moves on.
    const order = options.map((_, i) => (from + 1 + i) % options.length);
    const hit = order.find((i) => options[i]!.label.toLowerCase().startsWith(q));
    if (hit === undefined) return;
    if (open) setActive(hit);
    else if (options[hit]!.value !== value) onChange(options[hit]!.value);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const last = options.length - 1;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        openList();
      } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        jumpTo(e.key);
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((i) => Math.min(last, i + 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActive((i) => Math.max(0, i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActive(0);
        break;
      case "End":
        e.preventDefault();
        setActive(last);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        choose(active);
        break;
      case "Escape":
        e.preventDefault();
        setOpen(false);
        break;
      case "Tab":
        setOpen(false);
        break;
      default:
        if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) jumpTo(e.key);
    }
  };

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <button
        id={baseId}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onKeyDown}
        className={cn(
          "flex min-h-10 w-full items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 text-left text-sm text-ink max-sm:min-h-[44px]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50",
        )}
      >
        <span className={cn("min-w-0 flex-1", !selected && "text-muted")}>
          {selected ? <OptionText option={selected} /> : placeholder}
        </span>
        <ChevronDown
          size={16}
          aria-hidden
          className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")}
        />
      </button>

      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-labelledby={baseId}
          tabIndex={-1}
          className={cn(
            "absolute inset-x-0 z-20 max-h-72 overflow-y-auto overscroll-contain rounded-lg border border-border bg-card p-1 shadow-modal",
            upward ? "bottom-full mb-1" : "top-full mt-1",
          )}
        >
          {options.map((o, i) => {
            const isSelected = i === selectedIndex;
            return (
              <li
                key={o.value}
                id={optionId(i)}
                role="option"
                aria-selected={isSelected}
                // Keep focus on the trigger, where the keyboard handling lives.
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => active !== i && setActive(i)}
                onClick={() => choose(i)}
                className={cn(
                  "flex min-h-10 cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-sm text-ink max-sm:min-h-[44px]",
                  i === active && "bg-paper",
                )}
              >
                <span className="min-w-0 flex-1">
                  <OptionText option={o} />
                </span>
                <Check
                  size={15}
                  aria-hidden
                  className={cn("shrink-0 text-accent", !isSelected && "invisible")}
                />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function OptionText({ option }: { option: SelectMenuOption }) {
  return (
    <>
      <span className="block break-words font-medium">{option.label}</span>
      {option.detail && <span className="block break-words text-xs text-muted">{option.detail}</span>}
    </>
  );
}
