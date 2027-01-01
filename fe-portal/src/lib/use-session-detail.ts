"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAttention } from "@/components/attention/attention-provider";
import { ApiError, type Api } from "@/lib/api";
import { useQuietRefresh } from "@/lib/use-quiet-refresh";
import { useWorkspace } from "@/lib/workspace-context";

/** The server's own word that there is nothing here for this reader, now if not before. */
const notTheirs = (err: unknown) => err instanceof ApiError && (err.status === 403 || err.status === 404);

/**
 * How a session's page (a class or a private session, the admin's and the
 * instructor's, and the instructor's workshop) reads it: on opening, again
 * after anything done on the page (`changed`), and quietly behind it.
 *
 * `read`, `readAlongside` and `describeError` must keep their identity between
 * renders. `readAlongside` is what the page needs beside the session; it is
 * read with it, but not on a quiet refresh.
 */
export function useSessionDetail<T extends { id: string }, A = null>({
  id,
  read,
  readAlongside,
  describeError,
}: {
  id: string;
  read: (api: Api, id: string) => Promise<T>;
  readAlongside?: (api: Api) => Promise<A>;
  describeError: (err: unknown) => string;
}): {
  data: T | null;
  alongside: A | null;
  /** Only the first read shows the spinner; a re-read keeps the page, and any dialog open on it. */
  firstLoad: boolean;
  /** Why there is no page to show: the first read failed, or the session is no longer there for them. */
  error: string | null;
  /** The page is up but reading it again failed, so it may be out of date. What is typed on it stays. */
  stale: boolean;
  changed: () => Promise<void>;
} {
  const { api } = useWorkspace();
  const [data, setData] = useState<T | null>(null);
  const [alongside, setAlongside] = useState<A | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  /** The session on screen, if one is. */
  const shown = useRef<string | null>(null);

  // The latest load wins: a refresh begun before an action must not land after
  // it and put the old roster back.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const [d, a] = await Promise.all([read(api, id), readAlongside ? readAlongside(api) : null]);
      if (seq !== loadSeq.current) return;
      shown.current = id;
      setData(d);
      setAlongside(a);
      setStale(false);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      if (shown.current === id && !notTheirs(err)) setStale(true);
      else setError(describeError(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [api, id, read, readAlongside, describeError]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(async () => {
    if (!api) return;
    const seq = loadSeq.current;
    try {
      const d = await read(api, id);
      if (seq !== loadSeq.current) return;
      setData(d);
      setStale(false);
    } catch {
      // A missed refresh keeps the page as it is; the next one tries again.
    }
  }, [api, id, read]);
  useQuietRefresh(refresh);

  // What was just done here can finish something the bell counts (a free seat
  // filled, a series extended, the last check-in marked), so its number follows at once.
  const { refresh: refreshAttention } = useAttention();
  const changed = useCallback(() => {
    refreshAttention();
    return load();
  }, [load, refreshAttention]);

  return { data, alongside, firstLoad: loading && data?.id !== id, error, stale, changed };
}
