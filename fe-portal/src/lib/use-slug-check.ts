"use client";
import { useEffect, useState } from "react";
import type { Api } from "@/lib/api";
import { checkSlug, type SlugVerdict } from "@/lib/platform";

/**
 * Whether a new studio may have this slug, asked of the backend as it is typed.
 * Debounced; `verdict` is null while there is nothing to ask or no answer, and
 * `unchecked` is true when the asking failed. `usable` is whether the form may
 * be sent.
 */
export function useSlugCheck(api: Api, open: boolean, slug: string) {
  const [verdict, setVerdict] = useState<SlugVerdict | null>(null);
  const [checking, setChecking] = useState(false);
  const [unchecked, setUnchecked] = useState(false);

  useEffect(() => {
    setUnchecked(false);
    if (!open || !slug) {
      setVerdict(null);
      return;
    }
    let cancelled = false;
    setChecking(true);
    const timer = setTimeout(async () => {
      try {
        const result = await checkSlug(api, slug);
        if (!cancelled) setVerdict(result);
      } catch {
        // A failed check must not block the form — the create itself is the
        // authority and refuses the same slugs for the same reasons.
        if (!cancelled) {
          setVerdict(null);
          setUnchecked(true);
        }
      } finally {
        if (!cancelled) setChecking(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setChecking(false);
    };
  }, [api, open, slug]);

  return { verdict, checking, unchecked, usable: verdict ? verdict.available : unchecked };
}
