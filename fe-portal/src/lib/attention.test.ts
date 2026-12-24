import test from "node:test";
import assert from "node:assert";
import {
  dismissalBody,
  isWantedPurchase,
  purchaseParam,
  removeItemLocally,
  seeAllText,
  withWantedFirst,
  type AttentionGroup,
  type AttentionItem,
  appendOlder,
  markAllReadLocally,
  markUpdateReadLocally,
  unreadCount,
  updatesTabLabel,
  type AttentionUpdate,
  bellLabel,
  bubbleText,
  heldSummary,
  linesQuery,
  openingTab,
  removeLineLocally,
  rowAge,
  showsDot,
  summaryUnchecked,
  toDoTabLabel,
  type AttentionSummary,
  locationFromHref,
  locationParam,
  requestParam,
  reviewParam,
  withoutParams,
} from "./attention";

test("ATN-11 the bubble is hidden at 0, shows the number up to 99 and reads 99+ above it; the bell says how many there are to do", () => {
  assert.equal(bubbleText(0), null);
  assert.equal(bubbleText(-3), null);
  assert.equal(bubbleText(1), "1");
  assert.equal(bubbleText(99), "99");
  assert.equal(bubbleText(100), "99+");
  assert.equal(bubbleText(4000), "99+");
  assert.equal(bellLabel(3), "Notifications, 3 to do");
  assert.equal(bellLabel(150), "Notifications, 150 to do", "the label is the real count, not the capped one");
  assert.equal(bellLabel(0), "Notifications");
});

test("ATN-214 unread news is a dot, never a number: alone it shows the dot, beside work only the number, and the bell's name says both", () => {
  assert.equal(showsDot(0, 2), true);
  assert.equal(showsDot(4, 2), false, "the number is already there");
  assert.equal(showsDot(0, 0), false);
  assert.equal(showsDot(0, 2, true), false, "the ! is already there");
  assert.equal(bellLabel(4, 2), "Notifications, 4 to do, 2 new updates");
  assert.equal(bellLabel(0, 1), "Notifications, 1 new update");
});

test("ATN-215 the panel opens on To do, and on Updates only when there is nothing to do and something new", () => {
  assert.equal(openingTab({ needs_action: 2, unread_updates: 5 }), "to_do");
  assert.equal(openingTab({ needs_action: 0, unread_updates: 5 }), "updates");
  assert.equal(openingTab({ needs_action: 0, unread_updates: 0 }), "to_do");
  assert.equal(openingTab(null), "to_do", "no counts read yet");
});

test("ATN-216 a row's age is short, and after a week it is the day on the studio's clock", () => {
  const now = Date.parse("2026-10-27T17:00:00Z");
  const ago = (ms: number) => rowAge("Asia/Singapore", new Date(now - ms).toISOString(), now);
  const [min, hour, day] = [60_000, 3_600_000, 86_400_000];
  assert.equal(ago(20_000), "just now");
  assert.equal(ago(-5 * min), "just now", "a clock slightly ahead is not a negative age");
  assert.equal(ago(5 * min), "5 min ago");
  assert.equal(ago(3 * hour), "3 h ago");
  assert.equal(ago(2 * day), "2 d ago");
  assert.equal(ago(7 * day), "7 d ago");
  // 17:00 UTC on the 19th is already the 20th in Singapore.
  assert.equal(ago(8 * day), "20 Oct");
});

test("ATN-217 a row that stands for several asks for its lines by its own id, and dismissing one takes it off the list and the count", () => {
  const id = "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f";
  assert.deepEqual(linesQuery("check_in_unfinished:all"), { kind: "check_in_unfinished", subject: "all" });
  assert.deepEqual(linesQuery(`workshop_cancelled_unrefunded:${id}`), { kind: "workshop_cancelled_unrefunded", subject: id });
  const line = (n: string) => ({ id: n }) as AttentionItem;
  const after = removeLineLocally({ count: 60, items: [line("a"), line("b")] }, "a");
  assert.deepEqual(after, { count: 59, items: [line("b")] });
  assert.deepEqual(removeLineLocally(after, "gone"), after);
});

test("ATN-84 the ClassPass page's ?review= is read only when it is an id", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.equal(reviewParam(`?review=${id}`), id);
  assert.equal(reviewParam(`?location=x&review=${id}`), id);
  assert.equal(reviewParam(""), null);
  assert.equal(reviewParam("?review=nope"), null);
  assert.equal(reviewParam(`?request=${id}`), null);
});

test("ATN-12 a deep link's request and location are read from the query; a malformed or unreachable one is ignored", () => {
  const id = "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f";
  const loc = "a1b2c3d4-0000-4000-8000-000000000001";
  assert.equal(requestParam(`?request=${id}`), id);
  assert.equal(requestParam(`?location=${loc}&request=${id}`), id);
  assert.equal(requestParam(""), null);
  assert.equal(requestParam("?request=not-an-id"), null);
  assert.equal(requestParam("?request="), null);

  assert.equal(locationParam(`?location=${loc}`, [loc]), loc);
  assert.equal(locationParam(`?location=${loc}`, ["someone-elses"]), null, "a location the caller cannot reach is not switched to");
  assert.equal(locationParam("", [loc]), null);

  assert.equal(withoutParams(`?location=${loc}&request=${id}`, ["location"]), `?request=${id}`);
  assert.equal(withoutParams(`?location=${loc}`, ["location"]), "");
  assert.equal(withoutParams("?tab=a", ["location"]), "?tab=a");

  assert.equal(locationFromHref(`/admin/pt-requests?request=${id}&location=${loc}`), loc);
  assert.equal(locationFromHref("/admin/pt-requests"), null);
  assert.equal(locationFromHref(null), null);
});

const update = (id: string, read_at: string | null = null): AttentionUpdate => ({
  id,
  kind: "leave_decided",
  title: `t${id}`,
  detail: null,
  href: null,
  created_at: "2026-10-27T00:00:00.000Z",
  read_at,
});

test("ATN-149 the Updates tab: its label counts the unread, opening one or all marks them read in place, and an older page is appended without repeats", () => {
  assert.equal(updatesTabLabel(0), "Updates");
  assert.equal(updatesTabLabel(3), "Updates (3 new)");

  const list = [update("a"), update("b"), update("c", "2026-10-26T00:00:00.000Z")];
  assert.equal(unreadCount(list), 2);

  const at = "2026-10-27T01:00:00.000Z";
  const one = markUpdateReadLocally(list, "a", at);
  assert.equal(one[0]!.read_at, at);
  assert.equal(one[1]!.read_at, null);
  assert.equal(list[0]!.read_at, null, "the original list is not mutated");
  // Already read keeps its first time.
  assert.equal(markUpdateReadLocally(list, "c", at)[2]!.read_at, "2026-10-26T00:00:00.000Z");

  const all = markAllReadLocally(list, at);
  assert.equal(unreadCount(all), 0);
  assert.equal(all[2]!.read_at, "2026-10-26T00:00:00.000Z");

  const merged = appendOlder(list, [update("c"), update("d")]);
  assert.deepEqual(
    merged.map((u) => u.id),
    ["a", "b", "c", "d"],
  );
});

test("ATN-57 a dismissal is posted with the item's kind and subject, the row goes at once, and the group count and emptiness follow", () => {
  const id = "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f";
  assert.deepEqual(dismissalBody(`part_payment_silent:${id}`), { kind: "part_payment_silent", subject_id: id });

  const item = (n: string): AttentionItem => ({
    id: `part_payment_silent:${n}`,
    kind: "part_payment_silent",
    title: n,
    detail: "",
    href: null,
    location: null,
    occurred_at: "2026-10-26T00:00:00.000Z",
    shows_age: true,
    lines: null,
    dismissable: true,
    dismiss_label: "Keep waiting",
  });
  const groups: AttentionGroup[] = [
    { key: "payments_refunds", label: "Payments & refunds", count: 2, see_all_href: null, see_all: [], items: [item("a"), item("b")] },
    { key: "requests", label: "Requests", count: 1, see_all_href: null, see_all: [], items: [item("c")] },
  ];
  const after = removeItemLocally(groups, "part_payment_silent:a");
  assert.deepEqual(after[0]!.items.map((i) => i.id), ["part_payment_silent:b"]);
  assert.equal(after[0]!.count, 1);
  assert.equal(removeItemLocally(after, "part_payment_silent:b").length, 1, "an emptied group is dropped");
});

test("ATN-192 a See all link reads 'See all {n}', and names its page when the group has more than one", () => {
  const leave = { href: "/admin/leave", label: "Leave", count: 7 };
  const corporate = { href: "/admin/corporate-requests", label: "Corporate requests", count: 3 };
  assert.equal(seeAllText(leave, 1), "See all 7");
  assert.equal(seeAllText(leave, 2), "See all 7 Leave");
  assert.equal(seeAllText(corporate, 2), "See all 3 Corporate requests");
  assert.equal(seeAllText({ ...leave, label: "" }, 2), "See all 7", "a link with no page name falls back to the count alone");
});

test("ATN-58 Partial payments reads ?purchase= and lists that purchase first", () => {
  const id = "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f";
  assert.equal(purchaseParam(`?purchase=${id}`), id);
  assert.equal(purchaseParam("?purchase=nope"), null);
  assert.equal(purchaseParam(""), null);
  const rows = [{ id: "x" }, { id }, { id: "y" }];
  assert.deepEqual(withWantedFirst(rows, id).map((r) => r.id), [id, "x", "y"]);
  assert.deepEqual(withWantedFirst(rows, null), rows);
  assert.deepEqual(withWantedFirst(rows, "missing"), rows, "a purchase that is gone opens the page as normal");
});

test("ATN-99 the member page lists the wanted purchase first, whichever field carries the purchase id, and knows which row to highlight", () => {
  const id = "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f";
  const places = [
    { booking_id: "b1", purchase_id: "p1" },
    { booking_id: "b2", purchase_id: id },
    { booking_id: "b3", purchase_id: null },
  ];
  const byPurchase = (p: { purchase_id: string | null }) => p.purchase_id;
  assert.deepEqual(withWantedFirst(places, id, byPurchase).map((p) => p.booking_id), ["b2", "b1", "b3"]);
  assert.deepEqual(withWantedFirst(places, "p-gone", byPurchase), places, "a purchase that is gone opens the page as normal");
  assert.equal(isWantedPurchase(id, id), true);
  assert.equal(isWantedPurchase("p1", id), false);
  assert.equal(isWantedPurchase(null, id), false);
  assert.equal(isWantedPurchase(id, null), false);
});

test("ADM-02 a bell whose summary could not be read says so, instead of showing no bubble", () => {
  assert.equal(bubbleText(0, true), "!");
  assert.equal(bubbleText(7, true), "!");
  assert.equal(bellLabel(0, 0, true), "Notifications, couldn't check what needs attention");
  // A summary that did load is unchanged.
  assert.equal(bubbleText(0, false), null);
  assert.equal(bellLabel(3, 0, false), "Notifications, 3 to do");
});

test("ADM-02 a summary read for one workspace is never shown for another: a failed read at B does not show A's counts", () => {
  const a: AttentionSummary = { needs_action: 3, unread_updates: 1, total: 4, by_group: { leave: 3 } };
  const held = { key: "loc-a", summary: a };
  assert.equal(heldSummary(held, "loc-a"), a);
  assert.equal(heldSummary(held, "loc-b"), null);
  assert.equal(heldSummary(null, "loc-a"), null);
});

test("ADM-02 the bell is unchecked when the workspace in front has no summary and its last read failed, and only then", () => {
  const a: AttentionSummary = { needs_action: 3, unread_updates: 1, total: 4, by_group: {} };
  // B's read failed, with only A's summary held: unchecked, not A's counts.
  assert.equal(summaryUnchecked({ key: "loc-a", summary: a }, "loc-b", "loc-b"), true);
  // No summary and no failure yet: still loading, not unchecked.
  assert.equal(summaryUnchecked(null, "loc-b", null), false);
  // A failed poll at the workspace that has its summary keeps the last number.
  assert.equal(summaryUnchecked({ key: "loc-a", summary: a }, "loc-a", "loc-a"), false);
  // A failure that belongs to the workspace just left says nothing about this one.
  assert.equal(summaryUnchecked(null, "loc-b", "loc-a"), false);
});

test("ADM-02 the To do tab shows a count only when the summary loaded", () => {
  assert.equal(toDoTabLabel(0), "To do (0)");
  assert.equal(toDoTabLabel(4), "To do (4)");
  assert.equal(toDoTabLabel(null), "To do");
});
