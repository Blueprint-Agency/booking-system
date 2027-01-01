"use client";
import { useEffect, useSyncExternalStore } from "react";
import { Link } from "@/components/ui/link";
import { usePathname, useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { TwoFactorSetup } from "@/components/platform/two-factor-setup";
import { Button } from "@/components/ui";
import { signOutPortal, usePortalSession } from "@/lib/portal-auth";
import { currentSetupStep, goToSetupStep, onSetupStep } from "@/lib/two-factor-setup";

/**
 * Chrome for the super portal, and its sign-in gate.
 *
 * One bar, with links to its pages: the studio list, the platform-wide
 * Maintenance switch, and the operator's own two-factor. It looks deliberately unlike a studio's portal — this is
 * the surface where a studio can be suspended, and the operator should never be
 * a moment's confusion away from thinking they are inside one.
 *
 * **The gate.** The session is a `platform` pool bearer token in this
 * hostname's storage (`lib/portal-auth.ts`), which the edge never sees, so a
 * visitor with none is sent to `/login` from here, remembering where they were
 * going. Whether a session may *use* the super portal is the backend's call
 * (`PLATFORM_ADMIN_EMAIL`), and the page renders its refusal.
 *
 * One refusal is the shell's: an operator with no authenticator app yet is
 * shown how to set one up, in place of whichever page heard it.
 */
const NAV = [
  { href: "/platform", label: "Studios" },
  { href: "/platform/maintenance", label: "Maintenance" },
  { href: "/platform/two-factor", label: "Two-factor" },
];

export function PlatformShell({ children }: { children: React.ReactNode }) {
  const { isLoaded, session } = usePortalSession();
  const router = useRouter();
  const pathname = usePathname();
  const isSignedIn = session !== null;
  const setupStep = useSyncExternalStore(onSetupStep, currentSetupStep, () => null);

  // This session cannot be set up, only replaced. Signing out sends them to `/login` below.
  useEffect(() => {
    if (isSignedIn && setupStep === "sign_in") void signOutPortal();
  }, [isSignedIn, setupStep]);

  useEffect(() => {
    if (!isLoaded || isSignedIn) return;
    // The next session has its own place in the setup, if any.
    goToSetupStep(null);
    const next = `${pathname ?? ""}${window.location.search}`;
    router.replace(`/login?next=${encodeURIComponent(next)}`);
    // `pathname` is read, not watched: this runs when the session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, router]);

  return (
    <div className="flex min-h-screen flex-col bg-paper">
      {/* On a phone the links are a row of their own, under the name and Sign out. */}
      <header className="flex items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-ink px-4 py-3 text-paper max-md:flex-wrap md:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2 max-md:contents">
          <div className="min-w-0">
            <p className="text-sm font-semibold">ReserveToday</p>
            <p className="text-xs text-paper/70">Super portal — platform administration</p>
          </div>
          {session && !setupStep && (
            <nav
              className="flex items-center gap-1 whitespace-nowrap text-sm max-md:order-last max-md:-ml-2.5 max-md:basis-full"
              aria-label="Super portal"
            >
              {NAV.map(item => {
                const active = item.href === "/platform" ? pathname === item.href : pathname?.startsWith(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={
                      active
                        ? "rounded-md bg-paper/15 px-2.5 py-1 font-medium text-paper"
                        : "rounded-md px-2.5 py-1 text-paper/70 hover:bg-paper/10 hover:text-paper"
                    }
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          )}
        </div>
        {session && (
          <div className="flex shrink-0 items-center gap-3">
            <span className="hidden text-xs text-paper/70 sm:inline">{session.email}</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void signOutPortal().finally(() => router.push("/login"))}
            >
              Sign out
            </Button>
          </div>
        )}
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-4 md:px-6 md:py-8">
        {session && !setupStep ? (
          children
        ) : session && setupStep !== null && setupStep !== "sign_in" ? (
          <TwoFactorSetup step={setupStep} email={session.email} />
        ) : (
          <div className="flex justify-center py-16">
            <Loader2 className="h-5 w-5 animate-spin text-muted" />
          </div>
        )}
      </main>
    </div>
  );
}
