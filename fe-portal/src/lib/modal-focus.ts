/**
 * Where keyboard focus is as Tab is pressed: on the nth tab stop of the open
 * dialog, on the dialog itself (where it opens), on something else in it, or
 * outside it.
 */
export type FocusAt = number | "container" | "inside" | "outside";

/**
 * The tab stop a press of Tab must be sent to so that focus stays in the
 * dialog, or null when the browser's own move already keeps it there.
 */
export function tabTarget(stops: number, at: FocusAt, back: boolean): number | null {
  if (stops === 0) return null;
  const last = stops - 1;
  if (at === "outside") return back ? last : 0;
  if (at === "container") return back ? last : null;
  if (at === "inside") return null;
  if (back) return at === 0 ? last : null;
  return at === last ? 0 : null;
}
