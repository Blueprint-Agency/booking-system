"use client";
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Api } from "@/lib/api";
import { answeredElsewhere, loadError, reportableFailure, type LoadError } from "@/lib/failed-read";
import { reportError } from "@/lib/report-error";
import { useWorkspace } from "@/lib/workspace-context";

export interface ListRead<T> {
  /** What was last read for this `key`; null until something has been. Kept while it is read again, and when that fails. */
  data: T | null;
  /** The last read failed: with no `data` there is nothing to show, with some it may be out of date. */
  failed: LoadError | null;
  loading: boolean;
  /** Reads again, and settles once that has answered: after a save, or from Try again. */
  reload: () => Promise<void>;
  /** For a change already known here, such as a row just deleted. */
  setData: Dispatch<SetStateAction<T | null>>;
}

/**
 * A list a page shows and changes. Unlike `useRead` it stays on screen while it
 * is read again after a save. Only the newest request may land, and what was
 * read for another `key` (a location just left) is dropped at once, never drawn
 * under the new one.
 */
export function useList<T>(key: string, load: (api: Api) => Promise<T>, { scope }: { scope: string }): ListRead<T> {
  const { api } = useWorkspace();
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState<LoadError | null>(null);
  const [loading, setLoading] = useState(true);
  const [shownKey, setShownKey] = useState(key);
  if (shownKey !== key) {
    setShownKey(key);
    setData(null);
    setFailed(null);
    setLoading(true);
  }

  const latest = useRef(0);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  const reload = useCallback(async () => {
    if (!api) return;
    const seq = ++latest.current;
    setLoading(true);
    try {
      const answer = await loadRef.current(api);
      if (seq !== latest.current) return;
      setData(answer);
      setFailed(null);
      setLoading(false);
    } catch (err) {
      if (seq !== latest.current) return;
      // The session ended: the app is already leaving for the sign-in page.
      if (answeredElsewhere(err)) return;
      if (reportableFailure(err)) reportError(err, { scope });
      setFailed(loadError(err));
      setLoading(false);
    }
    // `key` names what `load` reads: another one reads again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key, scope]);

  useEffect(() => {
    void reload();
    return () => {
      // What is still on its way was for a page or a key since left.
      latest.current++;
    };
  }, [reload]);

  return { data, failed, loading, reload, setData };
}
