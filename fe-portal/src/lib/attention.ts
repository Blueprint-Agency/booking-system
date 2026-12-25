// Staff attention: the bell's wire shapes and the rules around them that need no
// React. Mirrors be/src/services/attention (`/portal/attention`).
import { formatDate } from "./formatters";

/** `GET /portal/attention/summary`. `by_group` keys are the sidebar badges'. */
export interface AttentionSummary {
  /** The rows of the To do tab. */
  needs_action: number;
  /** The unread rows of the Updates tab: a dot on the bell, never part of its number. */
  unread_updates: number;
  /** The bell's red number: work only. */
  total: number;
  by_group: Partial<
    Record<
      "pt_requests" | "corporate_requests" | "leave" | "check_in" | "classpass" | "paynow" | "part_payments",
      number
    >
  >;
}

export interface AttentionItem {
  /** `kind:subject_id`. */
  id: string;
  kind: string;
  title: string;
  detail: string;
  href: string | null;
  location: { id: string; name: string } | null;
  occurred_at: string;
  /** Whether the row says how old it is; if not, its detail carries the date that matters. */
  shows_age: boolean;
  /** How many situations the row stands for, when opening it lists them in the panel. */
  lines: number | null;
  dismissable: boolean;
  /** What dismissing it means ("Keep class"): the button's words. */
  dismiss_label: string | null;
}

/** `GET /portal/attention/lines`: what a row that stands for several opens into, the first of `count`. */
export interface AttentionLines {
  count: number;
  items: AttentionItem[];
}

/** A page that lists items the panel cut short: one per page a group's kinds link to. */
export interface AttentionSeeAll {
  href: string;
  /** What the page is called ("Leave"), to tell two links in one group apart. */
  label: string;
  count: number;
}

export interface AttentionGroup {
  key: string;
  label: string;
  count: number;
  /** The one page that lists the group, when one kind makes it up; null when several do. */
  see_all_href: string | null;
  see_all: AttentionSeeAll[];
  items: AttentionItem[];
}

/**
 * The text of a "See all" link: "See all 4", or, where the group has more than
 * one such link, "See all 4 Leave" so they can be told apart.
 */
export function seeAllText(link: AttentionSeeAll, linksInGroup: number): string {
  return linksInGroup > 1 && link.label ? `See all ${link.count} ${link.label}` : `See all ${link.count}`;
}

export interface AttentionUpdate {
  id: string;
  kind: string;
  title: string;
  detail: string | null;
  href: string | null;
  created_at: string;
  read_at: string | null;
}

/** `GET /portal/attention`. */
export interface AttentionPanelData {
  needs_action: { groups: AttentionGroup[] };
  updates: { items: AttentionUpdate[]; next_cursor: string | null };
}

// ── The Updates tab ─────────────────────────────────────────────────────────

/** The tab's label: the unread count beside it, nothing when all are read. */
export function updatesTabLabel(unread: number): string {
  return unread > 0 ? `Updates (${unread} new)` : "Updates";
}

export function unreadCount(updates: readonly AttentionUpdate[]): number {
  return updates.filter((u) => u.read_at === null).length;
}

/** Opening an update marks it read: the list shows that at once, without a refetch. */
export function markUpdateReadLocally(
  updates: readonly AttentionUpdate[],
  id: string,
  at: string,
): AttentionUpdate[] {
  return updates.map((u) => (u.id === id && u.read_at === null ? { ...u, read_at: at } : u));
}

export function markAllReadLocally(updates: readonly AttentionUpdate[], at: string): AttentionUpdate[] {
  return updates.map((u) => (u.read_at === null ? { ...u, read_at: at } : u));
}

/** "Show older": the next page goes on the end, and an update already shown is not shown twice. */
export function appendOlder(
  shown: readonly AttentionUpdate[],
  older: readonly AttentionUpdate[],
): AttentionUpdate[] {
  const have = new Set(shown.map((u) => u.id));
  return [...shown, ...older.filter((u) => !have.has(u.id))];
}

/**
 * The red bubble's text: nothing at 0, the number to 99, then "99+". When the
 * summary could not be read (`unchecked`) it is "!", never nothing: no bubble
 * would say that nothing needs attention.
 */
export function bubbleText(total: number, unchecked = false): string | null {
  if (unchecked) return "!";
  if (!(total > 0)) return null;
  return total > 99 ? "99+" : String(total);
}

/** Unread news alone is a dot with no number; beside a number it stays on its tab. */
export function showsDot(toDo: number, unread: number, unchecked = false): boolean {
  return unread > 0 && bubbleText(toDo, unchecked) === null;
}

/** What a screen reader hears for the bell: the real counts, not the capped one. */
export function bellLabel(toDo: number, unread = 0, unchecked = false): string {
  if (unchecked) return "Notifications, couldn't check what needs attention";
  return [
    "Notifications",
    ...(toDo > 0 ? [`${toDo} to do`] : []),
    ...(unread > 0 ? [`${unread} new ${unread === 1 ? "update" : "updates"}`] : []),
  ].join(", ");
}

/** The tab the panel opens on: the work, unless there is none and there is news. */
export function openingTab(summary: Pick<AttentionSummary, "needs_action" | "unread_updates"> | null): "to_do" | "updates" {
  return summary !== null && summary.needs_action === 0 && summary.unread_updates > 0 ? "updates" : "to_do";
}

const MINUTE_MS = 60_000;

/** "just now", "5 min ago", "3 h ago", "2 d ago", and after a week the day itself. */
export function rowAge(timezone: string, iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / MINUTE_MS));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days <= 7 ? `${days} d ago` : formatDate(timezone, iso, "d MMM");
}

/** A summary and the workspace it was read for ("" for the studio-wide view). */
export interface HeldSummary {
  key: string;
  summary: AttentionSummary;
}

/**
 * The summary to show for the workspace in front. One read for another
 * workspace is not its counts: after a switch, a failed read must not show the
 * workspace just left.
 */
export function heldSummary(held: HeldSummary | null, key: string): AttentionSummary | null {
  return held !== null && held.key === key ? held.summary : null;
}

/**
 * The workspace in front has no summary and its last read failed (`failedKey`
 * is the workspace that read was for): the bell cannot say what needs
 * attention, which is not the same as nothing.
 */
export function summaryUnchecked(
  held: HeldSummary | null,
  key: string,
  failedKey: string | null,
): boolean {
  return heldSummary(held, key) === null && failedKey === key;
}

/** The To do tab: a count only once the summary has been read. */
export function toDoTabLabel(count: number | null): string {
  return count === null ? "To do" : `To do (${count})`;
}

// ── Deep links ──────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `?request=` a bell link carries, or null when absent or not an id. */
export function requestParam(search: string): string | null {
  const id = new URLSearchParams(search).get("request");
  return id && UUID.test(id) ? id : null;
}

/** The `?review=` a bell link carries to the ClassPass page, or null when absent or not an id. */
export function reviewParam(search: string): string | null {
  const id = new URLSearchParams(search).get("review");
  return id && UUID.test(id) ? id : null;
}

/** The `?purchase=` a bell link carries to Partial payments, or null when absent or not an id. */
export function purchaseParam(search: string): string | null {
  const id = new URLSearchParams(search).get("purchase");
  return id && UUID.test(id) ? id : null;
}

/** A list with the wanted row first, so a deep link's row is on the first page. Unchanged if it isn't there. */
export function withWantedFirst<T>(
  rows: readonly T[],
  wanted: string | null,
  idOf: (row: T) => string | null = (r) => (r as { id: string }).id,
): T[] {
  const at = wanted ? rows.findIndex((r) => idOf(r) === wanted) : -1;
  if (at < 0) return [...rows];
  return [rows[at]!, ...rows.slice(0, at), ...rows.slice(at + 1)];
}

/** Whether a row's purchase is the one the bell linked to (the row to highlight). */
export function isWantedPurchase(purchaseId: string | null, wanted: string | null): boolean {
  return purchaseId !== null && wanted !== null && purchaseId === wanted;
}

// ── Dismissals ──────────────────────────────────────────────────────────────

/** The body of `POST /portal/attention/dismissals` for an item id (`kind:subject_id`). */
export function dismissalBody(itemId: string): { kind: string; subject_id: string } {
  const at = itemId.indexOf(":");
  return { kind: itemId.slice(0, at), subject_id: itemId.slice(at + 1) };
}

/** The query of `GET /portal/attention/lines` for a row's id. */
export function linesQuery(itemId: string): { kind: string; subject: string } {
  const { kind, subject_id } = dismissalBody(itemId);
  return { kind, subject: subject_id };
}

/** One of an opened row's lines, dismissed: gone at once, and the count with it. */
export function removeLineLocally(lines: AttentionLines, itemId: string): AttentionLines {
  const items = lines.items.filter((i) => i.id !== itemId);
  return { count: lines.count - (lines.items.length - items.length), items };
}

/** A dismissed item leaves the panel at once; its group's count follows, and an empty group goes. */
export function removeItemLocally(groups: readonly AttentionGroup[], itemId: string): AttentionGroup[] {
  return groups
    .map((g) =>
      g.items.some((i) => i.id === itemId)
        ? { ...g, count: Math.max(0, g.count - 1), items: g.items.filter((i) => i.id !== itemId) }
        : g,
    )
    .filter((g) => g.count > 0);
}

/** The `?location=` a bell link carries, if it is one of the caller's own locations. */
export function locationParam(search: string, accessibleIds: readonly string[]): string | null {
  const id = new URLSearchParams(search).get("location");
  return id && accessibleIds.includes(id) ? id : null;
}

/** The location a bell link names, read off its href (null for no link or no location). */
export function locationFromHref(href: string | null): string | null {
  if (!href) return null;
  const at = href.indexOf("?");
  if (at < 0) return null;
  const id = new URLSearchParams(href.slice(at)).get("location");
  return id && UUID.test(id) ? id : null;
}

/** A query string without the named params, with its `?` (or "" when none are left). */
export function withoutParams(search: string, names: readonly string[]): string {
  const params = new URLSearchParams(search);
  for (const name of names) params.delete(name);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}
