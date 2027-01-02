"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import {
  firstActive,
  jumpTarget,
  matchingOptions,
  moveActive,
  optionSections,
  placeList,
  SEARCH_FROM,
  type Move,
  type SelectMenuOption,
} from "@/lib/select-menu";
import { cn } from "@/lib/utils";

export { namedOptions, type SelectMenuOption } from "@/lib/select-menu";

const MOVES: Record<string, Move> = {
  ArrowDown: "next",
  ArrowUp: "previous",
  PageDown: "pageDown",
  PageUp: "pageUp",
  Home: "first",
  End: "last",
};

const MAX_HEIGHT = 360;

export interface SelectMenuProps {
  /** For a `<label htmlFor>`, which then names the select. */
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectMenuOption[];
  /** What the trigger shows while the value matches no option. */
  placeholder?: string;
  /** For a select with no visible `<label>`. */
  ariaLabel?: string;
  disabled?: boolean;
  /** On the wrapper: width and layout. */
  className?: string;
  /** `sm` for a toolbar or a list's footer. */
  size?: "md" | "sm";
  /** On the trigger: its border, padding and type, to match what it sits beside. */
  triggerClassName?: string;
  /** What the trigger shows in place of the chosen option, where that is too long for it. */
  triggerContent?: ReactNode;
  /** A search box over the list. Left out, a long list has one; `false` shows the whole list, as tall as there is room for. */
  search?: boolean;
  /**
   * False where choosing acts at once: a letter typed on the closed select
   * then does nothing, where it would pick the option it starts.
   */
  typeToPick?: boolean;
  /** As wide as the longest option, so choosing another never moves what is beside it. For `w-auto`. */
  fitOptions?: boolean;
  name?: string;
  /** Stops the form from submitting while nothing is chosen, and says so under the trigger. */
  required?: boolean;
  requiredMessage?: string;
  autoFocus?: boolean;
  /** Said to be required, by a form that does its own checking. `required` says it too. */
  "aria-required"?: boolean;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}

/**
 * The portal's one dropdown. A native `<select>` hands its list to the browser,
 * which draws it in the OS's own type, over as much of the screen as it likes;
 * this draws the list itself. `native-selects.test.ts` keeps it the only one.
 *
 * The combobox pattern: focus stays on the trigger, or on the search box of a
 * long list, and the highlighted option is `aria-activedescendant`. Arrow keys,
 * Page Up/Down, Home/End, Enter, Escape and type-to-jump work as they do on a
 * native select.
 *
 * To make "nothing chosen" selectable (All locations, None), pass it as an
 * option with value `""`. `placeholder` is only what shows before a choice.
 *
 * The list is in the browser's top layer, so no dialog, drawer or scrolling
 * panel cuts it off. Inside a dialog it is rendered in that dialog, since a
 * screen reader hides everything outside an `aria-modal` one.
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
  size = "md",
  triggerClassName,
  triggerContent,
  search,
  typeToPick = true,
  fitOptions,
  name,
  required,
  requiredMessage = "Choose an option.",
  autoFocus,
  "aria-required": ariaRequired,
  "aria-invalid": ariaInvalid,
  "aria-describedby": describedBy,
}: SelectMenuProps) {
  const autoId = useId();
  const baseId = id ?? autoId;
  const listId = `${baseId}-list`;
  const errorId = `${baseId}-required`;
  const optionId = (i: number) => `${baseId}-opt-${i}`;

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  /** Where the open list is rendered; null while it is closed. */
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState(-1);
  const [query, setQuery] = useState("");
  const [upward, setUpward] = useState(false);
  const [searchName, setSearchName] = useState("Search");
  const [refused, setRefused] = useState(false);
  const typed = useRef({ text: "", at: 0 });
  /** True while the pointer, not the keyboard, moves the highlight: a hover must not scroll the list. */
  const byPointer = useRef(false);

  const open = host !== null && !disabled;
  const searches = search ?? options.length >= SEARCH_FROM;
  const shown = useMemo(() => matchingOptions(options, searches ? query : ""), [options, query, searches]);
  const sections = useMemo(() => optionSections(options, shown), [options, shown]);
  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null;
  const missing = refused && required && !selected?.value;

  const openList = () => {
    const trigger = triggerRef.current;
    if (disabled || !trigger) return;
    // Safari does not focus a button that is pressed, and the keys are heard on it.
    trigger.focus({ preventScroll: true });
    setSearchName(["Search", ariaLabel ?? trigger.labels[0]?.textContent?.trim()].filter(Boolean).join(" "));
    byPointer.current = false;
    typed.current = { text: "", at: 0 };
    setQuery("");
    setActive(firstActive(options, matchingOptions(options, ""), selectedIndex));
    const floats = typeof HTMLElement.prototype.showPopover === "function";
    setHost((floats && rootRef.current?.closest<HTMLElement>('[role="dialog"]')) || document.body);
  };

  const close = useCallback((refocus: boolean) => {
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
    setHost(null);
  }, []);

  // A choice goes through the hidden field as a real input event, so whatever
  // listens for changes around a native select (a dialog that asks before it
  // throws work away) hears this one too.
  const pick = (i: number) => {
    const field = fieldRef.current;
    const option = options[i];
    if (!field || !option || option.disabled || option.value === value) return;
    setRefused(false);
    // The value has left the list, so the field is empty already: writing "" to it is no event.
    if (field.value === option.value) return onChange(option.value);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, option.value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const choose = (i: number) => {
    if (!options[i] || options[i].disabled) return;
    close(true);
    pick(i);
  };

  // Placed before it paints, and again whenever the page moves under it.
  const place = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const popup = popupRef.current;
    const trigger = triggerRef.current;
    if (!open || !popup || !trigger) return;
    // A browser without popovers still has the fixed position and the z-index.
    if (popup.showPopover && !popup.matches(":popover-open")) popup.showPopover();
    popup.style.width = "";
    popup.style.maxWidth = "";
    // Rounded up: a fraction short, and the longest option wraps.
    const natural = popup.offsetWidth + 1;
    // The class's limit is on what the options ask for; a wider trigger has a list as wide.
    popup.style.maxWidth = "none";
    let side: boolean | undefined;
    place.current = () => {
      const list = listRef.current;
      if (!list) return;
      const view = window.visualViewport;
      const at = placeList(
        trigger.getBoundingClientRect(),
        {
          width: natural,
          height: Math.min(search === false ? Infinity : MAX_HEIGHT, popup.offsetHeight - list.clientHeight + list.scrollHeight),
        },
        {
          top: view?.offsetTop ?? 0,
          left: view?.offsetLeft ?? 0,
          width: view?.width ?? window.innerWidth,
          height: view?.height ?? window.innerHeight,
        },
        side,
      );
      side = at.upward;
      setUpward(at.upward);
      popup.style.top = `${at.top}px`;
      popup.style.left = `${at.left}px`;
      popup.style.width = `${at.width}px`;
      popup.style.maxHeight = `${at.maxHeight}px`;
    };
    place.current();
    const onMove = (e: Event) => {
      if (!(e.target instanceof Node && popup.contains(e.target))) place.current();
    };
    const view = window.visualViewport;
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    view?.addEventListener("resize", onMove);
    view?.addEventListener("scroll", onMove);
    return () => {
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
      view?.removeEventListener("resize", onMove);
      view?.removeEventListener("scroll", onMove);
    };
  }, [open, search]);
  useLayoutEffect(() => {
    if (open) place.current();
  }, [open, shown]);

  // On a touch screen the search box waits to be tapped: focusing it would
  // bring the keyboard up over a list that may not need searching.
  useLayoutEffect(() => {
    if (open && !window.matchMedia("(pointer: coarse)").matches) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const within = (target: EventTarget | null) =>
      rootRef.current?.contains(target as Node) || popupRef.current?.contains(target as Node);
    const onPress = (e: PointerEvent) => {
      if (within(e.target)) return;
      close(false);
      // Pressing a dialog's backdrop closes the list, not the dialog as well.
      const dialog = rootRef.current?.closest('[role="dialog"]');
      if (!dialog || dialog.contains(e.target as Node)) return;
      const swallow = (click: Event) => {
        click.preventDefault();
        click.stopPropagation();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.addEventListener("pointerdown", () => window.removeEventListener("click", swallow, true), {
        capture: true,
        once: true,
      });
    };
    const onFocus = (e: FocusEvent) => {
      if (!within(e.target)) close(false);
    };
    // Ahead of every other listener: Escape here closes the list and nothing
    // around it, and Tab leaves from the trigger, which a focus trap knows.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        close(true);
      } else if (e.key === "Tab") {
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);

  // Keep the highlighted option in view as the keyboard moves through a long list.
  const activeId = open && shown.includes(active) ? optionId(active) : undefined;
  useLayoutEffect(() => {
    if (!activeId || byPointer.current) return;
    document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, shown]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (disabled || e.nativeEvent.isComposing) return;
    const inSearch = e.target === searchRef.current;
    const letter = e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey;
    const now = e.timeStamp;
    const typing = typed.current.text !== "" && now - typed.current.at <= 600;

    if (letter && !inSearch && (e.key !== " " || typing)) {
      e.preventDefault();
      if (!open && !typeToPick) return;
      typed.current = { text: typing ? typed.current.text + e.key : e.key, at: now };
      const hit = jumpTarget(options, open ? active : selectedIndex, typed.current.text);
      if (!open) pick(hit);
      else if (shown.includes(hit)) {
        byPointer.current = false;
        setActive(hit);
      }
      return;
    }
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        openList();
      }
      return;
    }
    if (e.key === "Enter" || (e.key === " " && !inSearch)) {
      e.preventDefault();
      if (shown.includes(active)) choose(active);
      return;
    }
    const move = MOVES[e.key];
    // In the search box Home and End belong to the text.
    if (!move || (inSearch && (e.key === "Home" || e.key === "End"))) return;
    e.preventDefault();
    byPointer.current = false;
    setActive(moveActive(options, shown, active, move));
  };

  const longest = fitOptions
    ? [placeholder, ...options.map((o) => (o.trailing ? `${o.label} -- ${o.trailing}` : o.label))].reduce((a, b) => (b.length > a.length ? b : a))
    : undefined;

  const row = (i: number) => {
    const o = options[i];
    const isSelected = i === selectedIndex;
    return (
      <div
        key={i}
        id={optionId(i)}
        role="option"
        aria-selected={isSelected}
        aria-disabled={o.disabled || undefined}
        onMouseMove={() => {
          if (active === i || o.disabled) return;
          byPointer.current = true;
          setActive(i);
        }}
        onClick={() => choose(i)}
        className={cn(
          "flex min-h-11 items-center gap-3 rounded-sm px-3 py-1.5 text-sm text-ink md:min-h-9",
          o.disabled ? "cursor-not-allowed text-muted" : "cursor-pointer",
          i === active && "bg-warm",
        )}
      >
        <OptionText option={o} />
        <Check size={15} aria-hidden className={cn("shrink-0 text-accent", !isSelected && "invisible")} />
      </div>
    );
  };

  return (
    <div ref={rootRef} className={cn("relative w-full min-w-0", className)}>
      <button
        ref={triggerRef}
        id={baseId}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeId}
        aria-label={ariaLabel}
        aria-required={required || ariaRequired || undefined}
        aria-invalid={ariaInvalid || missing || undefined}
        aria-describedby={[describedBy, missing && errorId].filter(Boolean).join(" ") || undefined}
        disabled={disabled}
        autoFocus={autoFocus}
        onClick={(e) => {
          // A press on its label comes here too, and a label only gives focus.
          const pressed = (el?: HTMLElement) => {
            const at = el?.getBoundingClientRect();
            return at && e.clientX >= at.left && e.clientX <= at.right && e.clientY >= at.top && e.clientY <= at.bottom;
          };
          if (open) close(true);
          else if (pressed(e.currentTarget.labels[0]) && !pressed(e.currentTarget)) e.currentTarget.focus();
          else openList();
        }}
        onKeyDown={onKeyDown}
        className={cn(
          "flex w-full items-center gap-2 rounded-lg border border-border bg-card px-3 text-left text-ink",
          // On a phone both are 44px, as the fields beside them are; `sm` keeps the smaller words of a filter.
          size === "sm" ? "min-h-11 py-1 text-xs md:min-h-8" : "min-h-11 py-2 text-sm md:min-h-10",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50",
          (ariaInvalid || missing) && "border-error",
          triggerClassName,
        )}
      >
        <span
          data-longest={longest}
          className={cn(
            "min-w-0 flex-1",
            longest &&
              "after:invisible after:block after:h-0 after:overflow-hidden after:whitespace-nowrap after:font-medium after:content-[attr(data-longest)]",
            !selected && "text-muted",
          )}
        >
          {triggerContent ?? (selected ? <OptionText option={selected} /> : placeholder)}
        </span>
        <ChevronDown
          size={16}
          aria-hidden
          className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")}
        />
      </button>
      {/* What the form sees: the value under `name`, and a submit refused while
          `required` and empty. After the trigger, which a wrapping label names. */}
      <input
        ref={fieldRef}
        type="text"
        tabIndex={-1}
        aria-hidden="true"
        autoComplete="off"
        data-1p-ignore=""
        data-lpignore="true"
        data-form-type="other"
        name={name}
        required={required}
        disabled={disabled}
        value={selected ? value : ""}
        onChange={(e) => {
          const next = options.find((o) => o.value === e.target.value);
          if (next && !next.disabled) onChange(next.value);
        }}
        onInvalid={() => setRefused(true)}
        onFocus={() => triggerRef.current?.focus()}
        className="pointer-events-none absolute inset-x-0 top-0 h-10 w-full opacity-0"
      />
      {missing && (
        <p id={errorId} role="alert" className="mt-1 text-xs text-error">
          {requiredMessage}
        </p>
      )}

      {open &&
        createPortal(
          <div
            ref={popupRef}
            popover="manual"
            // Keep focus where the keyboard handling lives.
            onMouseDown={(e) => {
              if (e.target !== searchRef.current) e.preventDefault();
            }}
            // React passes these on to whatever the select sits in.
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className={cn(
              // `h-auto`: a popover's own height is fit-content, in which Safari
              // squashes the list to nothing, leaving a line under the trigger.
              "fixed inset-auto z-[60] m-0 flex h-auto w-max max-w-[min(28rem,calc(100vw-1rem))] overflow-hidden rounded-lg border border-border bg-card p-0 text-left font-normal text-ink shadow-modal",
              // The search box stays beside the trigger, where it does not move as the list shortens.
              upward ? "flex-col-reverse" : "flex-col",
            )}
          >
            {searches && (
              <div
                className={cn(
                  "flex shrink-0 items-center gap-2 border-border px-3",
                  upward ? "border-t" : "border-b",
                )}
              >
                <Search size={15} aria-hidden className="shrink-0 text-muted" />
                <input
                  ref={searchRef}
                  type="text"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-activedescendant={activeId}
                  aria-label={searchName}
                  placeholder="Search"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => {
                    const next = e.target.value;
                    const hits = matchingOptions(options, next);
                    byPointer.current = false;
                    setQuery(next);
                    setActive(firstActive(options, hits, next.trim() ? -1 : selectedIndex));
                  }}
                  onKeyDown={onKeyDown}
                  className="h-11 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted focus-visible:outline-none md:h-10"
                />
              </div>
            )}
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={ariaLabel}
              aria-labelledby={ariaLabel ? undefined : baseId}
              className={cn(
                "min-h-0 flex-auto overflow-y-auto overscroll-contain",
                // No padding above a first heading: rows would show through it, above the stuck heading.
                shown.length > 0 && (sections[0]?.group == null ? "p-1" : "px-1 pb-1"),
                // A little over a heading's height, so the keyboard never leaves the highlighted row under the stuck one.
                sections.some((s) => s.group !== null) && "scroll-pt-10",
              )}
            >
              {sections.map((s, n) =>
                s.group === null ? (
                  // Under a group that has ended, a line says they are none of it.
                  <div key={`group-${n}`} role="presentation" className={cn(n > 0 && "mt-1 border-t border-border pt-1")}>
                    {s.indexes.map(row)}
                  </div>
                ) : (
                  <div key={`group-${n}`} role="group" aria-labelledby={`${baseId}-group-${n}`}>
                    {/* Stays at the top of the list while its group scrolls under it. */}
                    <div
                      id={`${baseId}-group-${n}`}
                      role="presentation"
                      className={cn(
                        "border-b border-border px-3 pb-1.5 pt-3 text-xs font-semibold text-muted",
                        n > 0 && "mt-1",
                        // One with an explanation wraps, and is too tall to keep over its options.
                        options[s.indexes[0]].groupDetail
                          ? "break-words"
                          : cn(
                              "sticky top-0 z-10 truncate bg-card",
                              // A list that starts with no heading keeps its top padding: stick over that too.
                              sections[0].group === null && "-top-1",
                            ),
                      )}
                    >
                      {s.group}
                      {options[s.indexes[0]].groupDetail && <span className="block font-normal">{options[s.indexes[0]].groupDetail}</span>}
                    </div>
                    {s.indexes.map(row)}
                  </div>
                ),
              )}
            </div>
            <p role="status" className={cn("text-sm text-muted", shown.length === 0 && "px-4 py-3")}>
              {shown.length === 0 && (options.length === 0 ? "Nothing to choose from" : "No matches")}
            </p>
          </div>,
          host,
        )}
    </div>
  );
}

function OptionText({ option }: { option: SelectMenuOption }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <span className="min-w-0 flex-1">
        <span className="block break-words font-medium">{option.label}</span>
        {option.detail && <span className="block break-words text-xs text-muted">{option.detail}</span>}
      </span>
      {option.trailing && <span className="shrink-0 tabular-nums text-muted">{option.trailing}</span>}
    </span>
  );
}
