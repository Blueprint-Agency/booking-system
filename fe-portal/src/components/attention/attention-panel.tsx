"use client";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { ApiError } from "@/lib/api";
import { X } from "lucide-react";
import { LoadFailure } from "@/components/ui";
import { answeredElsewhere, reportableFailure } from "@/lib/failed-read";
import { useWorkspace } from "@/lib/workspace-context";
import { reportError } from "@/lib/report-error";
import { cn } from "@/lib/utils";
import {
  appendOlder,
  dismissalBody,
  linesQuery,
  locationFromHref,
  markAllReadLocally,
  markUpdateReadLocally,
  openingTab,
  removeItemLocally,
  removeLineLocally,
  toDoTabLabel,
  unreadCount,
  updatesTabLabel,
  type AttentionItem,
  type AttentionLines,
  type AttentionPanelData,
  type AttentionUpdate,
} from "@/lib/attention";
import { AttentionLinesList } from "./attention-lines";
import { useAttention } from "./attention-provider";
import { ToDoGroup, UpdateRow } from "./attention-rows";

type Tab = "to_do" | "updates";
const TABS: readonly Tab[] = ["to_do", "updates"];

/** Rows each group shows before "See all". */
const ROWS_PER_GROUP = 5;

/** How long the toast offers Undo after a dismissal. */
const UNDO_MS = 8_000;

/**
 * The panel the bell opens: a popover under the bell from `lg`, a full-height
 * sheet below it. Portalled to the body because the top bar's backdrop blur
 * would otherwise become the containing block of a `fixed` child.
 *
 * It reads the full list each time it opens, and again while it is open when
 * either count moves or anything asks for a refresh, so what it shows is what
 * the bell counts. A To do row that
 * stands for several situations opens a list of them in place of the tab.
 */
export function AttentionPanel({
  onClose,
  returnFocusTo,
}: {
  onClose: () => void;
  returnFocusTo: RefObject<HTMLElement | null>;
}) {
  const { api, accessibleLocations, setActiveLocationId } = useWorkspace();
  const { summary, refresh, refreshes } = useAttention();
  const [tab, setTab] = useState<Tab>(() => openingTab(summary));
  const [data, setData] = useState<AttentionPanelData | null>(null);
  const [older, setOlder] = useState<AttentionUpdate[]>([]);
  // undefined: no older page loaded yet, so the first page's cursor leads.
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [failed, setFailed] = useState(false);
  // The row whose list is open, and that list once read.
  const [opened, setOpened] = useState<AttentionItem | null>(null);
  const [lines, setLines] = useState<AttentionLines | null>(null);
  const [linesFailed, setLinesFailed] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const counts = `${summary?.needs_action ?? 0}:${summary?.unread_updates ?? 0}`;

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.get<AttentionPanelData>("/portal/attention", {
          limit_per_group: ROWS_PER_GROUP,
        });
        if (!cancelled) {
          setData(res);
          setFailed(false);
        }
      } catch (err) {
        if (!cancelled && !answeredElsewhere(err)) setFailed(true);
        if (reportableFailure(err)) reportError(err, { scope: "attention-panel" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, counts, refreshes]);

  const openedId = opened?.id ?? null;
  useEffect(() => {
    if (!api || !openedId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.get<AttentionLines>("/portal/attention/lines", linesQuery(openedId));
        if (cancelled) return;
        setLines(res);
        setLinesFailed(false);
      } catch (err) {
        if (cancelled) return;
        // Nothing left behind it: dealt with since the list was read.
        if (err instanceof ApiError && err.status === 404) setOpened(null);
        else if (!answeredElsewhere(err)) setLinesFailed(true);
        if (reportableFailure(err)) reportError(err, { scope: "attention-lines" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, openedId, refreshes]);

  function openLines(item: AttentionItem) {
    setLines(null);
    setLinesFailed(false);
    setOpened(item);
  }

  /** Back to the tab. The row that had focus is gone, so the panel takes it. */
  function closeLines() {
    setOpened(null);
    panel.current?.focus();
  }

  // Escape goes back from an open list, else closes the panel; focus moves in on
  // open and returns to the bell on close. A press outside the panel closes it
  // too. It is a listener, not a backdrop, so the press still reaches what was
  // pressed (the panel must never stand between the page and the person), and
  // focus is left where the press put it. The bell is left to its own click,
  // which toggles; a toast is left alone, so its Undo can be pressed.
  const escape = useRef(onClose);
  const close = useRef(onClose);
  const pressedOutside = useRef(false);
  useEffect(() => {
    close.current = onClose;
    escape.current = opened ? closeLines : onClose;
  });
  useEffect(() => {
    const back = returnFocusTo.current;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") escape.current();
    };
    const onPress = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (panel.current?.contains(target) || back?.contains(target)) return;
      if (target.closest("[data-sonner-toaster]")) return;
      pressedOutside.current = true;
      close.current();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
      if (!pressedOutside.current) back?.focus();
    };
  }, [returnFocusTo]);

  /** On a phone the sheet covers the page, so Tab stays inside it. */
  function keepFocusIn(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || !panel.current || window.matchMedia("(min-width: 1024px)").matches) return;
    const stops = [...panel.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled])")].filter(
      (el) => el.tabIndex >= 0,
    );
    const [first, last] = [stops[0], stops.at(-1)];
    if (!first || !last) return;
    const at = document.activeElement;
    if (e.shiftKey ? at === first || at === panel.current : at === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  }

  const groups = data?.needs_action.groups ?? [];
  // Null while neither the summary nor the list has been read: no "(0)" for a read that has no answer.
  const toDo = summary?.needs_action ?? (data ? groups.reduce((n, g) => n + g.count, 0) : null);
  const unread = summary?.unread_updates ?? 0;
  // The first page comes with the panel; "Show older" appends pages after it.
  const updates = appendOlder(data?.updates.items ?? [], older);
  const cursor = olderCursor !== undefined ? olderCursor : (data?.updates.next_cursor ?? null);

  async function showOlder() {
    if (!api || !cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await api.get<AttentionPanelData>("/portal/attention", {
        limit_per_group: 1,
        updates_before: cursor,
      });
      setOlder((prev) => appendOlder(prev, res.updates.items));
      setOlderCursor(res.updates.next_cursor);
    } catch (err) {
      reportError(err, { scope: "attention-updates-older" });
    } finally {
      setLoadingOlder(false);
    }
  }

  /** Opening an update marks it read (the row is bold until then), then follows its link. */
  function openUpdate(u: AttentionUpdate) {
    if (u.read_at === null) {
      const at = new Date().toISOString();
      setData((d) => (d ? { ...d, updates: { ...d.updates, items: markUpdateReadLocally(d.updates.items, u.id, at) } } : d));
      setOlder((prev) => markUpdateReadLocally(prev, u.id, at));
      void (async () => {
        try {
          await api?.post(`/portal/attention/updates/${u.id}/read`);
        } catch (err) {
          reportError(err, { scope: "attention-update-read" });
        } finally {
          refresh();
        }
      })();
    }
    follow(u.href);
  }

  async function markAllRead() {
    if (!api) return;
    const at = new Date().toISOString();
    setData((d) => (d ? { ...d, updates: { ...d.updates, items: markAllReadLocally(d.updates.items, at) } } : d));
    setOlder((prev) => markAllReadLocally(prev, at));
    // The button goes with the last unread row.
    panel.current?.focus();
    try {
      await api.post("/portal/attention/updates/read-all");
    } catch (err) {
      reportError(err, { scope: "attention-update-read-all" });
    } finally {
      refresh();
    }
  }
  const showLocation = accessibleLocations.length > 1;

  /**
   * An admin's studio-wide "do nothing is fine". The row goes at once and a
   * toast offers Undo; there is no question first. A 404 means it was already
   * gone (resolved, or dismissed by someone else), which is the same outcome.
   */
  async function dismissItem(item: AttentionItem) {
    if (!api) return;
    setData((d) =>
      d ? { ...d, needs_action: { groups: removeItemLocally(d.needs_action.groups, item.id) } } : d,
    );
    const left = lines && removeLineLocally(lines, item.id);
    setLines(left);
    if (left?.count === 0) setOpened(null);
    // The button that was pressed is gone with its row.
    panel.current?.focus();
    try {
      await api.post("/portal/attention/dismissals", dismissalBody(item.id));
      toast.success("Hidden for every admin", {
        description: item.title,
        duration: UNDO_MS,
        // Not the portal's usual top right: there it covers the bell and the panel's tabs.
        position: "bottom-right",
        action: { label: "Undo", onClick: () => void undoDismissal(item) },
      });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) {
        reportError(err, { scope: "attention-dismiss" });
        toast.error("Couldn't hide that. Try again.");
      }
    } finally {
      // The panel too: a line dismissed inside an opened row changes that row's
      // own count and total, and may leave the bell's number as it was.
      refresh();
    }
  }

  /** The toast outlives the panel, so this must work with it closed. */
  async function undoDismissal(item: AttentionItem) {
    if (!api) return;
    try {
      await api.post("/portal/attention/dismissals/undo", dismissalBody(item.id));
    } catch (err) {
      reportError(err, { scope: "attention-dismiss-undo" });
      toast.error("Couldn't undo that.");
    } finally {
      refresh();
    }
  }

  /** Follow a link: switch the workspace first when it names another location, then close. */
  function follow(href: string | null) {
    const target = locationFromHref(href);
    if (target && accessibleLocations.some((l) => l.id === target)) setActiveLocationId(target);
    onClose();
  }

  const rowActions = {
    onFollow: follow,
    onOpenLines: openLines,
    onDismiss: (item: AttentionItem) => void dismissItem(item),
  };
  const tryAgain = () => {
    setFailed(false);
    setLinesFailed(false);
    refresh();
  };

  function tabContent() {
    if (opened) {
      return (
        <AttentionLinesList
          key={opened.id}
          row={opened}
          lines={lines}
          failed={linesFailed}
          showLocation={showLocation}
          onBack={closeLines}
          onRetry={tryAgain}
          {...rowActions}
        />
      );
    }
    if (failed && !data) return <LoadFailure what="notifications" onRetry={tryAgain} />;
    if (!data) return <Note>Loading…</Note>;
    if (tab === "to_do") {
      if (groups.length === 0) return <Note>You&apos;re all caught up.</Note>;
      return groups.map((g) => <ToDoGroup key={g.key} group={g} showLocation={showLocation} {...rowActions} />);
    }
    if (updates.length === 0) return <Note>No updates.</Note>;
    return (
      <>
        {unreadCount(updates) > 0 && (
          <div className="flex justify-end border-b border-border px-2">
            <button
              type="button"
              onClick={() => void markAllRead()}
              className="min-h-11 rounded-md px-2 text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            >
              Mark all as read
            </button>
          </div>
        )}
        <ul>
          {updates.map((u) => (
            <UpdateRow key={u.id} update={u} onOpen={openUpdate} />
          ))}
        </ul>
        {cursor && (
          <button
            type="button"
            disabled={loadingOlder}
            onClick={() => void showOlder()}
            className="block min-h-11 w-full px-4 text-center text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent disabled:opacity-60"
          >
            {loadingOlder ? "Loading…" : "Show older"}
          </button>
        )}
      </>
    );
  }

  const tabLabel: Record<Tab, string> = { to_do: toDoTabLabel(toDo), updates: updatesTabLabel(unread) };

  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="pointer-events-none fixed inset-0 z-50">
      {/* Below `lg` the sheet fills the screen over a dimmed page; from `lg` there is no backdrop at all. */}
      <div className="pointer-events-auto absolute inset-0 bg-overlay lg:hidden" onClick={onClose} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-label="Notifications"
        tabIndex={-1}
        onKeyDown={keepFocusIn}
        data-testid="attention-panel"
        className={cn(
          "pointer-events-auto absolute inset-0 flex flex-col bg-card shadow-modal outline-none",
          "lg:inset-auto lg:right-6 lg:top-[3.75rem] lg:max-h-[min(36rem,calc(100vh-5rem))] lg:w-[26rem] lg:overflow-hidden lg:rounded-xl lg:border lg:border-border",
        )}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-2">
          <div
            role="tablist"
            aria-label="Notifications"
            className="flex gap-1"
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              const next = tab === "to_do" ? "updates" : "to_do";
              setOpened(null);
              setTab(next);
              document.getElementById(`attention-tab-${next}`)?.focus();
            }}
          >
            {TABS.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`attention-tab-${t}`}
                aria-selected={tab === t}
                aria-controls="attention-tabpanel"
                tabIndex={tab === t ? 0 : -1}
                onClick={() => {
                  setOpened(null);
                  setTab(t);
                }}
                className={cn(
                  "min-h-10 rounded-md px-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                  tab === t ? "bg-accent/10 font-medium text-accent" : "text-muted hover:text-ink",
                )}
              >
                {tabLabel[t]}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close notifications"
            className="rounded-md p-2.5 text-muted hover:bg-paper hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div
          role="tabpanel"
          id="attention-tabpanel"
          aria-labelledby={`attention-tab-${tab}`}
          className="flex-1 overflow-y-auto overscroll-contain"
        >
          {tabContent()}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-8 text-center text-sm text-muted">{children}</p>;
}
