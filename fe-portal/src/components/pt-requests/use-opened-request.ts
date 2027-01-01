"use client";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useRequestDeepLink } from "@/components/attention/deep-links";
import { requestParam } from "@/lib/attention";

/** The `id` of a request's row, which a bell link scrolls to. */
export const requestRowId = (id: string) => `request-${id}`;
/** The `id` of what opens under it. */
export const requestDetailsId = (id: string) => `request-${id}-details`;

/**
 * The one request a list has open, and the bell's `?request=<id>` link to it: the
 * row opens, first in the list so that it is on the page drawn, and is scrolled
 * to. The list may have been read before the link's request was sent or moved
 * on, so a link followed while already here asks `prepare` for a fresh one. A
 * request that isn't there leaves the page as it is.
 */
export function useOpenedRequest<T extends { id: string }>({
  items,
  loading,
  ready,
  prepare,
  onLink,
}: {
  /** What the page has read, whichever of it a tab is showing. */
  items: readonly T[];
  loading: boolean;
  /** Whether there is anything to ask yet. */
  ready: boolean;
  /** Before a link opens its row. `opening`: the page opened on it, so its first read is fresh enough. */
  prepare: (id: string, opening: boolean) => Promise<void>;
  /** The link's request is here: bring its tab to the front. */
  onLink?: (item: T) => void;
}) {
  const wanted = requestParam(`?${useSearchParams().toString()}`);
  const [openId, setOpenId] = useState<string | null>(null);
  const [link, setLink] = useState<{ id: string | null; n: number }>({ id: null, n: 0 });

  const [prepared, setPrepared] = useState<string | null>(null);
  // The param is dropped once its row is open: the same link followed again is a new one.
  if (wanted === null && prepared !== null) setPrepared(null);
  const openedOn = useRef(wanted);
  const prepareRef = useRef(prepare);
  useEffect(() => {
    prepareRef.current = prepare;
  });
  useEffect(() => {
    if (!ready) return;
    const opening = openedOn.current === wanted;
    openedOn.current = null;
    if (!wanted || prepared === wanted) return;
    let cancelled = false;
    void prepareRef.current(wanted, opening).then(() => {
      if (!cancelled) setPrepared(wanted);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, wanted, prepared]);

  useRequestDeepLink(items, loading || prepared !== wanted, (item) => {
    onLink?.(item);
    setOpenId(item.id);
    setLink((was) => ({ id: item.id, n: was.n + 1 }));
  });

  useEffect(() => {
    if (!link.id) return;
    const row = document.getElementById(requestRowId(link.id));
    row?.scrollIntoView({ block: "start" });
    row?.querySelector<HTMLElement>("[aria-expanded]")?.focus({ preventScroll: true });
  }, [link]);

  return {
    openId,
    toggle: (id: string) => setOpenId((was) => (was === id ? null : id)),
    /**
     * Closes it, and puts a link's row back where it belongs: another tab was
     * pressed, or it was dealt with. Then it is named, as another may have been
     * opened while that was saving.
     */
    close: (dealtWith?: string) => {
      const closes = (id: string | null) => dealtWith === undefined || id === dealtWith;
      setOpenId((was) => (closes(was) ? null : was));
      setLink((was) => (closes(was.id) ? { id: null, n: was.n } : was));
    },
    /** The request a link opened: first in its list (`withWantedFirst`). */
    linkedId: link.id,
    /** Goes up with each link followed: part of the list's paging key, so it starts at page one. */
    linkNo: link.n,
  };
}
