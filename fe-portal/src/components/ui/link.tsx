"use client";
import { useEffect, useState, type ComponentProps } from "react";
import NextLink from "next/link";
import { linkIntent } from "@/lib/link-intent";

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
 * data; the page reads its data when it opens, as ever.
 *
 * `onSight` keeps the frame for the menus: a handful of links, tapped with no
 * pause first, whose page then gives way to the loading frame at once however
 * slow the answer. Elsewhere a tap shows the app's own spinner (`AppLoader`)
 * until the page arrives.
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
  /** Fetch the loading frame as soon as the link is on screen. For a menu, not a list. */
  onSight?: boolean;
}) {
  const [wanted, setWanted] = useState(false);
  const [intent] = useState(() => linkIntent(setWanted));
  useEffect(() => intent.stop, [intent]);

  return (
    <NextLink
      {...props}
      prefetch={wanted ? true : onSight ? "auto" : false}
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
      }}
    />
  );
}
