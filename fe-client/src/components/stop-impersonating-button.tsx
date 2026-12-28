"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { currentImpersonationGrant } from "@/lib/impersonation-handoff";
import { signOutMember, useMemberSessionQuiet } from "@/lib/member-auth";

/**
 * The banner's Stop button. Signs the impersonation session out against the
 * backend first — that revokes it, so a sibling tab still showing the member is
 * refused on its next request, and the backend logs the end — then posts
 * to `/stop-impersonating`, which clears the grant cookie and closes the tab.
 *
 * The form still posts if the sign-out fails: `signOutMember` forgets the token
 * in this browser whatever the backend said, and the session expires with the
 * grant within the hour.
 */
export function StopImpersonatingButton() {
  const [stopping, setStopping] = useState(false);
  const router = useRouter();
  const { isLoaded, session } = useMemberSessionQuiet();
  const userId = session?.userId ?? null;

  // The server drew the banner from the grant cookie, which goes when the
  // session changes (`lib/member-auth.ts`). Ask it again then, so the banner
  // never stands over a member's own session.
  useEffect(() => {
    if (isLoaded && !stopping && currentImpersonationGrant() === null) router.refresh();
  }, [isLoaded, userId, stopping, router]);

  async function stop(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stopping) return;
    setStopping(true);
    const form = event.currentTarget;
    try {
      await signOutMember();
    } finally {
      form.submit();
    }
  }

  return (
    <form action="/stop-impersonating" method="post" className="shrink-0" onSubmit={stop}>
      <button
        type="submit"
        disabled={stopping}
        className="whitespace-nowrap rounded-full border border-ink/30 px-3 py-1 text-xs font-semibold text-ink hover:bg-ink/10 transition-colors disabled:opacity-60"
      >
        Stop
        <span className="hidden sm:inline"> impersonating</span>
      </button>
    </form>
  );
}
