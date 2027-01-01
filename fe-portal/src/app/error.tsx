"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { reportError } from "@/lib/report-error";

/**
 * Route-segment error boundary for the portal. Catches runtime errors thrown
 * while rendering any admin/instructor page and shows a recoverable fallback
 * instead of a blank screen. `retry()` re-fetches and re-renders the segment
 * (`reset()` only re-renders, so a page whose server payload failed would fail
 * again).
 */
export default function Error({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    reportError(error, { boundary: "route", digest: error.digest });
  }, [error]);

  return (
    <div className="flex min-h-dvh items-center justify-center px-6 py-16">
      <div className="max-w-md text-center">
        <p className="text-xs uppercase tracking-widest text-muted">Error</p>
        <h1 className="mt-3 text-2xl font-bold text-ink">Something went wrong</h1>
        <p className="mt-2 text-sm text-muted">
          An unexpected error occurred while loading this page.
        </p>
        {error.digest && (
          <p className="mt-3 wrap-anywhere text-xs text-muted">Reference: {error.digest}</p>
        )}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <Button onClick={() => retry()}>Try again</Button>
          <Link
            href="/"
            className="inline-flex h-10 pointer-coarse:min-h-tap items-center justify-center rounded-lg border border-border bg-card px-4 text-sm font-medium text-ink transition-colors hover:bg-paper"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}
