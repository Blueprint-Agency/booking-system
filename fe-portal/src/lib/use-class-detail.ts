"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAttention } from "@/components/attention/attention-provider";
import type { Api } from "@/lib/api";
import { useQuietRefresh } from "@/lib/use-quiet-refresh";
import { useWorkspace } from "@/lib/workspace-context";

/**
 * How both class pages (admin and instructor) read their class: on opening,
 * again after anything done on the page (`changed`), and quietly behind it.
 *
 * `read`, `readAlongside` and `describeError` must keep their identity between
 * renders. `readAlongside` is what the page needs beside the class; it is read
 * with it, but not on a quiet refresh.
 */
export function useClassDetail<T extends { id: string }, A = null>({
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
  error: string | null;
  changed: () => Promise<void>;
} {
  const { api } = useWorkspace();
  const [data, setData] = useState<T | null>(null);
  const [alongside, setAlongside] = useState<A | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
      setData(d);
      setAlongside(a);
    } catch (err) {
      if (seq === loadSeq.current) setError(describeError(err));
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
      if (seq === loadSeq.current) setData(d);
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

  return { data, alongside, firstLoad: loading && data?.id !== id, error, changed };
}
