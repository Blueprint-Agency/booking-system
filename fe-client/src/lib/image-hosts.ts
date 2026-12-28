/**
 * The hosts Next's image optimizer may fetch from (`next.config.ts`): the
 * platform's own CDN, which serves everything uploaded through the portal, and
 * the stock photos in `data/images.ts`.
 *
 * Anyone can ask the optimizer for any address these admit, so a host belongs
 * here only when we decide what it serves. A studio's photo may also be a URL on
 * a site of its own; the browser loads that directly (`imageIsOptimized`), and
 * the page's `img-src` already allows any https host.
 */
const OPTIMIZED = [
  { hostname: "cdn.reservetoday.app", pathname: "/" },
  { hostname: "images.unsplash.com", pathname: "/photo-" },
];

export const IMAGE_REMOTE_PATTERNS = OPTIMIZED.map(({ hostname, pathname }) => ({
  protocol: "https" as const,
  hostname,
  pathname: `${pathname}**`,
}));

/** Whether `next/image` may optimize `src`. If not, render it `unoptimized`. */
export function imageIsOptimized(src: string): boolean {
  try {
    const url = new URL(src);
    return OPTIMIZED.some(
      ({ hostname, pathname }) =>
        url.protocol === "https:" && url.host === hostname && url.pathname.startsWith(pathname),
    );
  } catch {
    return false;
  }
}
