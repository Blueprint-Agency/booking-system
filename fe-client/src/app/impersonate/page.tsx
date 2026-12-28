"use client";

import { useEffect, useRef, useState } from "react";
import { adoptImpersonation } from "@/lib/member-auth";
import { readImpersonationHandoff } from "@/lib/impersonation-handoff";

/**
 * Where a studio admin lands in the member app as the member they impersonate.
 * The portal opens `/impersonate#token=…&grant=…`; the backend confirms that the
 * pair is an impersonation session, and only then does the token become this
 * hostname's member session, with the grant beside it. Any other link leaves
 * the session already here as it was.
 *
 * A full navigation rather than a router push, so the server layout reads the
 * grant cookie and shows the banner from the first account page.
 */
export default function ImpersonatePage() {
  const [refused, setRefused] = useState(false);
  // The link is read once: it leaves the address bar as it is read.
  const read = useRef(false);

  useEffect(() => {
    if (read.current) return;
    read.current = true;
    const handoff = readImpersonationHandoff(window.location.hash);
    // Off the address bar and out of history either way: it held a session token.
    window.history.replaceState(null, "", window.location.pathname);
    void (async () => {
      if (handoff && (await adoptImpersonation(handoff))) window.location.replace("/account");
      else setRefused(true);
    })();
  }, []);

  if (refused) {
    return (
      <main className="min-h-screen grid place-items-center bg-paper px-4 text-sm text-ink">
        We couldn&apos;t open this member&apos;s account. Start again from the portal.
      </main>
    );
  }
  return <main className="min-h-screen bg-paper" aria-busy="true" />;
}
