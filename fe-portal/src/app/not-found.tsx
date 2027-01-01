import Link from "next/link";
import { buttonStyles } from "@/components/ui/button";

/** Default 404 page for unmatched portal routes. */
export default function NotFound() {
  return (
    <div className="flex min-h-dvh items-center justify-center px-6 py-16">
      <div className="max-w-md text-center">
        <p className="text-xs text-muted">404</p>
        <h1 className="mt-1 text-title font-semibold text-ink">Page not found</h1>
        <p className="mt-2 text-sm text-muted">
          The page you&rsquo;re looking for doesn&rsquo;t exist or has moved.
        </p>
        <Link
          href="/"
          className={buttonStyles({ className: "mt-6" })}
        >
          Back home
        </Link>
      </div>
    </div>
  );
}
