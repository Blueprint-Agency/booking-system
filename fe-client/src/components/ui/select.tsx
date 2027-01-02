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
  type SelectOption,
} from "@/lib/select-list";
import { cn } from "@/lib/utils";

const MOVES: Record<string, Move> = {
  ArrowDown: "next",
  ArrowUp: "previous",
  PageDown: "pageDown",
  PageUp: "pageUp",
  Home: "first",
  End: "last",
};

const MAX_HEIGHT = 340;

/**
 * The app's one dropdown. A native `<select>` hands its list to the browser,
 * which draws it in the OS's own type and colours — oversized, grey and blue,
 * nothing like the page around it. This draws the list itself, as a card in
 * the same language as the rest of the member app. `native-selects.test.ts`
 * keeps it the only one.
 *
 * The combobox pattern: focus stays on the trigger, or on the search box of a
 * long list, and the highlighted option is `aria-activedescendant`. Arrow keys,
 * Page Up/Down, Home/End, Enter, Escape and type-to-jump work as they do on a
 * native select. A `<label htmlFor={id}>` names it.
 *
 * To make "nothing chosen" selectable (All locations, Not set), pass it as an
 * option with value `""`. `placeholder` is only what the trigger shows when
 * the value matches no option.
 *
 * The list is in the browser's top layer, so no sheet or scrolling panel cuts
 * it off. Inside a dialog it is rendered in that dialog, since a screen reader
 * hides everything outside an `aria-modal` one.
 */
export function Select({
  id,
  value,
  onChange,
  options,
  placeholder = "Select…",
  ariaLabel,
  disabled,
  className,
  triggerClassName,
  triggerContent,
  search,
  name,
  required,
  requiredMessage = "Choose an option.",
  "aria-invalid": ariaInvalid,
  "aria-describedby": describedBy,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  /** For a select with no visible `<label>`. */
  ariaLabel?: string;
  disabled?: boolean;
  /** On the wrapper — width and layout. */
  className?: string;
  /** On the trigger — its border, padding and type, to match the fields beside it. */
  triggerClassName?: string;
  /** What the trigger shows in place of the chosen option, where that is too long for it. */
  triggerContent?: ReactNode;
  /** A search box over the list. Left out, a long list has one. */
  search?: boolean;
  name?: string;
  /** Stops the form from submitting while nothing is chosen, and says so under the trigger. */
  required?: boolean;
  requiredMessage?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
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
  // listens for changes around a native select hears this one too.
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
          height: Math.min(MAX_HEIGHT, popup.offsetHeight - list.clientHeight + list.scrollHeight),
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
  }, [open]);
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
      // Pressing a sheet's backdrop closes the list, not the sheet as well.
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
          "flex min-h-[44px] items-center gap-2 rounded-lg px-3 py-2 text-sm md:min-h-[40px]",
          o.disabled ? "cursor-not-allowed text-muted" : "cursor-pointer text-ink",
          i === active && "bg-ink/[0.05]",
          isSelected && "font-semibold",
        )}
      >
        <span className="min-w-0 flex-1 break-words">
          {o.label}
          {o.detail && <span className="block text-xs font-normal text-muted">{o.detail}</span>}
        </span>
        {o.trailing && <span className="shrink-0 font-normal tabular-nums text-muted">{o.trailing}</span>}
        <Check size={15} aria-hidden className={cn("shrink-0 text-accent", !isSelected && "invisible")} />
      </div>
    );
  };

  return (
    <div ref={rootRef} className={cn("relative", className)}>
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
        aria-required={required || undefined}
        aria-invalid={ariaInvalid || missing || undefined}
        aria-describedby={[describedBy, missing && errorId].filter(Boolean).join(" ") || undefined}
        disabled={disabled}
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
          "flex w-full min-h-[44px] items-center gap-2 rounded-xl border border-ink/10 bg-card px-3.5 text-left text-sm text-ink transition-colors",
          "focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60",
          open && "border-accent",
          triggerClassName,
          (ariaInvalid || missing) && "border-error",
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate", !selected && "text-muted")}>
          {triggerContent ?? (selected ? selected.label : placeholder)}
        </span>
        <ChevronDown
          size={16}
          aria-hidden
          className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-180")}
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
        className="pointer-events-none absolute inset-x-0 top-0 h-[44px] w-full opacity-0"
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
              "fixed inset-auto z-[80] m-0 flex h-auto w-max max-w-[min(22rem,calc(100vw-2rem))] overflow-hidden p-0 text-left font-normal text-ink",
              "rounded-xl border border-ink/5 bg-card shadow-modal animate-drop-in",
              // The search box stays beside the trigger, where it does not move as the list shortens.
              upward ? "flex-col-reverse origin-bottom" : "flex-col origin-top",
            )}
          >
            {searches && (
              <div
                className={cn(
                  "flex shrink-0 items-center gap-2 border-ink/10 px-4",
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
                  className="h-[44px] w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted focus-visible:outline-none"
                />
              </div>
            )}
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={ariaLabel}
              aria-labelledby={ariaLabel ? undefined : baseId}
              className={cn("min-h-0 flex-auto overflow-y-auto overscroll-contain", shown.length > 0 && "p-1")}
            >
              {sections.map((s, n) =>
                s.group === null ? (
                  s.indexes.map(row)
                ) : (
                  <div key={`group-${n}`} role="group" aria-labelledby={`${baseId}-group-${n}`}>
                    <div
                      id={`${baseId}-group-${n}`}
                      role="presentation"
                      className={cn(
                        "px-3 pb-1 pt-2 text-xs font-semibold text-muted",
                        n > 0 && "mt-1 border-t border-ink/10",
                      )}
                    >
                      {s.group}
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
