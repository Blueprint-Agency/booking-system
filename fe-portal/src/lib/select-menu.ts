/** What `SelectMenu` decides, apart from the page: which options show, where the keyboard goes, where the list sits. */

export interface SelectMenuOption {
  value: string;
  label: string;
  /** A second, quieter line: what tells two options of one name apart. */
  detail?: string;
  /** Drawn right-aligned in tabular figures: a price, a count. */
  trailing?: string;
  /** The heading this option sits under. Options of one group come together. */
  group?: string;
  /** Shown but not to be chosen: the keyboard skips it. */
  disabled?: boolean;
}

/** Options for rows that are an id and a name: locations, rooms, entities. */
export const namedOptions = (rows: readonly { id: string; name: string }[]): SelectMenuOption[] =>
  rows.map((r) => ({ value: r.id, label: r.name }));

/** A "Pay with" list: a package that cannot pay stays in it, greyed over its reason, so staff can say why. */
export const payingPackageOptions = (
  packages: readonly { id: string; label: string; disabled: boolean; note: string | null }[],
): SelectMenuOption[] =>
  packages.map((p) => ({
    value: p.id,
    label: p.label,
    disabled: p.disabled,
    detail: (p.disabled && p.note) || undefined,
  }));

/** From this many options a list is long enough to search. */
export const SEARCH_FROM = 10;

// Accents and the joins in a zone's name ("Asia/Kuala_Lumpur") are nothing anyone types.
const searchable = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\s_/]+/g, " ")
    .trim();

/** The indexes of the options holding every word of `query` in their label or detail, in their own order. */
export function matchingOptions(options: readonly SelectMenuOption[], query: string): number[] {
  const words = searchable(query).split(" ").filter(Boolean);
  const all = options.map((_, i) => i);
  if (words.length === 0) return all;
  return all.filter((i) => {
    const text = searchable(`${options[i].label} ${options[i].detail ?? ""}`);
    return words.every((w) => text.includes(w));
  });
}

export interface OptionSection {
  /** Null for options that sit under no heading. */
  group: string | null;
  indexes: number[];
}

/** The shown options split at each change of group, never reordered. */
export function optionSections(options: readonly SelectMenuOption[], shown: readonly number[]): OptionSection[] {
  const sections: OptionSection[] = [];
  for (const i of shown) {
    const group = options[i].group ?? null;
    const last = sections.at(-1);
    if (last && last.group === group) last.indexes.push(i);
    else sections.push({ group, indexes: [i] });
  }
  return sections;
}

export type Move = "next" | "previous" | "first" | "last" | "pageDown" | "pageUp";
const PAGE = 10;

/** Where a key takes the highlight among the shown options: past disabled ones, and stopping at either end. -1 for nowhere. */
export function moveActive(
  options: readonly SelectMenuOption[],
  shown: readonly number[],
  active: number,
  move: Move,
): number {
  const open = shown.filter((i) => !options[i].disabled);
  if (open.length === 0) return -1;
  const last = open[open.length - 1];
  if (move === "first") return open[0];
  if (move === "last") return last;
  const at = open.indexOf(active);
  if (at < 0) return move === "previous" || move === "pageUp" ? last : open[0];
  const by = { next: 1, previous: -1, pageDown: PAGE, pageUp: -PAGE }[move];
  return open[Math.max(0, Math.min(open.length - 1, at + by))];
}

/** What is highlighted as the list opens or its search is cleared: the chosen option if it is there, else the first. */
export function firstActive(
  options: readonly SelectMenuOption[],
  shown: readonly number[],
  selected: number,
): number {
  return shown.includes(selected) && !options[selected].disabled
    ? selected
    : moveActive(options, shown, -1, "first");
}

/**
 * Type-to-jump: the option `typed` leads to from `from`, or -1. One letter,
 * pressed once or again and again, moves on to the next option starting with
 * it; more letters narrow down, staying put while the current option still fits.
 */
export function jumpTarget(options: readonly SelectMenuOption[], from: number, typed: string): number {
  const text = typed.toLowerCase();
  if (!text || options.length === 0) return -1;
  const oneLetter = [...text].every((c) => c === text[0]);
  const query = oneLetter ? text[0] : text;
  const start = from < 0 ? 0 : from + (oneLetter ? 1 : 0);
  for (let n = 0; n < options.length; n++) {
    const i = (start + n) % options.length;
    if (!options[i].disabled && options[i].label.toLowerCase().startsWith(query)) return i;
  }
  return -1;
}

export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface Placement {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  upward: boolean;
}

const GAP = 4;
const MARGIN = 8;
/** Less room than this beside the trigger, and the list lies over it instead. */
const MIN_HEIGHT = 180;

/**
 * Where the list goes, in viewport coordinates: under the trigger, or over it
 * when it does not fit below and there is more room above, and never past the
 * edge of what can be seen. `viewport` is the visual viewport, so an on-screen
 * keyboard counts as an edge. `upward` keeps an open list on the side it opened
 * on while a search shortens it.
 */
export function placeList(
  trigger: Box,
  list: { width: number; height: number },
  viewport: Box,
  upward?: boolean,
): Placement {
  const top = viewport.top + MARGIN;
  const bottom = viewport.top + viewport.height - MARGIN;
  const left = viewport.left + MARGIN;
  const right = viewport.left + viewport.width - MARGIN;

  const width = Math.min(Math.max(list.width, trigger.width), right - left);
  const x = Math.max(left, Math.min(trigger.left, right - width));

  const below = bottom - (trigger.top + trigger.height + GAP);
  const above = trigger.top - GAP - top;
  const up = upward ?? (below < list.height && above > below);
  const room = up ? above : below;

  const beside = room >= Math.min(list.height, MIN_HEIGHT);
  const maxHeight = Math.max(0, Math.min(list.height, beside ? room : bottom - top));
  const y = up ? trigger.top - GAP - maxHeight : trigger.top + trigger.height + GAP;
  return { top: Math.max(top, Math.min(y, bottom - maxHeight)), left: x, width, maxHeight, upward: up };
}
