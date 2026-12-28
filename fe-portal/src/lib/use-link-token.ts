"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { forgetLinkToken, hideLinkToken, takeLinkToken, type LinkTokenOptions } from "./link-token";

/**
 * The token in this page's mailed link (`link-token.ts`), taken out of the
 * address bar once read. `ready` is false only while a page opened without one
 * looks for the one a reload left: the server cannot know of it, so say nothing
 * about the link until then.
 */
export function useLinkToken(
  param: string,
  { onlyOnReload = false }: LinkTokenOptions = {},
): { token: string | null; ready: boolean } {
  const inAddress = useSearchParams()?.get(param) ?? null;
  const [link, setLink] = useState({ token: inAddress, ready: inAddress !== null });
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    clearTimeout(leaving.current);
    // The browser's storage, which only an effect may read.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLink({ token: takeLinkToken(param, { onlyOnReload }), ready: true });
    // After Next's router has mounted: until then it does not hear of a changed
    // address, and would write the old one back on its next update.
    const timer = setTimeout(() => hideLinkToken(param));
    const { pathname } = window.location;
    return () => {
      clearTimeout(timer);
      // Left for another page: coming back to this one is not a reload of it.
      if (onlyOnReload) leaving.current = setTimeout(() => forgetLinkToken(param, pathname));
    };
  }, [param, onlyOnReload]);

  return link;
}
