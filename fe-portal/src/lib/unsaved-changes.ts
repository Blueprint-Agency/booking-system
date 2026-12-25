// Which clicks would take someone off a form they have not saved, and whether
// the form differs from what it was filled with. `useUnsavedChanges` asks first.

export interface LinkClick {
  /** The link's resolved address (`anchor.href`). */
  href: string;
  /** The link's `target` attribute, "" when it has none. */
  target: string;
  /** Whether the link downloads a file instead of opening a page. */
  download: boolean;
  button: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Whether a click on a link leaves the page at `here`. One that opens another
 * tab, saves a file, starts an email or a call, or stays on this page (a
 * `#section`) loses nothing, so it is not asked about.
 */
export function clickLeavesPage(click: LinkClick, here: string): boolean {
  if (click.button !== 0 || click.ctrlKey || click.metaKey || click.shiftKey || click.altKey) return false;
  if (click.download) return false;
  if (click.target && !["_self", "_parent", "_top"].includes(click.target.toLowerCase())) return false;
  const to = new URL(click.href, here);
  if (to.protocol !== "http:" && to.protocol !== "https:") return false;
  const from = new URL(here);
  return to.origin !== from.origin || to.pathname !== from.pathname || to.search !== from.search;
}

/**
 * The room to compare with the stored one. A room since archived is not in the
 * picker, which empties itself: nobody edited that, so it still reads as stored.
 */
export function roomEntered(
  roomId: string,
  stored: { locationId: string; roomId: string },
  rooms: readonly { id: string; location_id: string }[],
): string {
  const offered = rooms.some((r) => r.id === stored.roomId && r.location_id === stored.locationId);
  return roomId === "" && !offered ? stored.roomId : roomId;
}

/** Whether two form values hold the same thing, whatever order their keys were written in. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].every((k) => sameValue(x[k], y[k]));
}
