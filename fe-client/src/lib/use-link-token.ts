"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { hideLinkToken, takeLinkToken } from "./link-token";

/**
 * The token in this page's mailed link (`link-token.ts`), taken out of the
 * address bar once read. `ready` is false only while a reloaded page looks for
 * the one it kept: the server cannot know of it, so say nothing about the link
 * until then.
 */
export function useLinkToken(param: string): { token: string | null; ready: boolean } {
  const inAddress = useSearchParams().get(param);
  const [link, setLink] = useState({ token: inAddress, ready: inAddress !== null });

  useEffect(() => {
    setLink({ token: takeLinkToken(param), ready: true });
    // After Next's router has mounted: until then it does not hear of a changed
    // address, and would write the old one back on its next update.
    const timer = setTimeout(() => hideLinkToken(param));
    return () => clearTimeout(timer);
  }, [param]);

  return link;
}
