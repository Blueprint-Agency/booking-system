import { ChevronLeft } from "lucide-react";
import { Link } from "./link";

/** Back to the page this one was opened from, over its title. */
export function BackLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    // Drawn up into the page's own padding: its height is the space a thumb needs, not a gap to see.
    <Link
      href={href}
      className="-ml-1 -mt-2 inline-flex min-h-11 items-center gap-1 rounded-sm pr-1 text-sm font-semibold text-accent hover:underline md:-mt-1 md:mb-1 md:min-h-9 pointer-coarse:min-h-tap"
    >
      <ChevronLeft aria-hidden className="h-5 w-5" /> {children}
    </Link>
  );
}
