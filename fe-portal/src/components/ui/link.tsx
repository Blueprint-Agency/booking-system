"use client";
import { useEffect, useState, type ComponentProps } from "react";
import NextLink from "next/link";
import { useBrand } from "@/components/brand/brand-provider";
import { linkIntent, savesData } from "@/lib/link-intent";
import { readPageAhead } from "@/lib/page-reads";
import { usePageOpened } from "@/lib/use-page-opened";

/**
 * `next/link`, fetching a page ahead when somebody is about to open it
 * (`lib/link-intent.ts`) rather than when its link comes on screen. The menus,
 * the timetable and every list of links use this one.
 *
 * Every page here is rendered per request (the hostname picks the studio), so
 * on sight the framework can fetch only the frame around it: the section's
 * `loading.tsx`, two requests a link. Opening the page still asks for the page.
 * A month of classes cost some ninety requests that way. A pointer resting on a
 * link, a finger held on it or keyboard focus fetches the whole page instead,
 * and opening it then waits for nothing. What is fetched ahead holds no studio
 * data: that is asked for when the link is followed, never before
 * (`lib/page-reads.ts`). It is then older than the page's own read would be by
 * the time the page took to come: two seconds at most, or the page asks again.
 * A browser set to save data fetches no page ahead.
 *
 * `onSight` is for the menus: a handful of links, tapped with no pause first.
 * Theirs are fetched whole as they come on screen, once the page in front has
 * what it came for. Fetching only the frame took as many requests and made the
 * tap slower: React holds a frame it has shown for 300 ms before it shows what
 * replaces it, however soon that is there. Elsewhere a tap shows the app's own
 * spinner (`AppLoader`) until the page arrives.
 */
export function Link({
  onSight = false,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
  onClick,
  ...props
}: Omit<ComponentProps<typeof NextLink>, "prefetch"> & {
  /** Fetch the page's code as soon as the link is on screen. For a menu, not a list. */
  onSight?: boolean;
}) {
  const { timezone } = useBrand();
  const opened = usePageOpened();
  const [wanted, setWanted] = useState(false);
  const [intent] = useState(() => linkIntent(setWanted));
  useEffect(() => intent.stop, [intent]);

  return (
    <NextLink
      {...props}
      prefetch={(wanted || (onSight && opened)) && !savesData()}
      onMouseEnter={(e) => {
        intent.arrive();
        onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        intent.leave();
        onMouseLeave?.(e);
      }}
      onFocus={(e) => {
        intent.arrive();
        onFocus?.(e);
      }}
      onBlur={(e) => {
        intent.leave();
        onBlur?.(e);
      }}
      onTouchStart={(e) => {
        intent.arrive();
        onTouchStart?.(e);
      }}
      onTouchMove={(e) => {
        intent.leave();
        onTouchMove?.(e);
      }}
      onTouchEnd={(e) => {
        intent.leave();
        onTouchEnd?.(e);
      }}
      onTouchCancel={(e) => {
        intent.leave();
        onTouchCancel?.(e);
      }}
      onClick={(e) => {
        intent.follow();
        onClick?.(e);
        // Opened here and now, not in a new tab: the page's data comes with its code.
        const a = e.currentTarget;
        const elsewhere = e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.hasAttribute("download");
        if (!e.defaultPrevented && !elsewhere && (!a.target || a.target === "_self")) readPageAhead(a.href, timezone);
      }}
    />
  );
}
