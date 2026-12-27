"use client";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import NextLink from "next/link";

/** How long the pointer rests on a link before its page is fetched, so crossing a timetable fetches nothing. */
const INTENT_MS = 80;

/**
 * `next/link`, fetching a page ahead when somebody is about to open it rather
 * than when its link comes on screen. The menus, the timetable and every list
 * of links use this one.
 *
 * Every page here is rendered per request (the hostname picks the studio), and
 * for such a page the framework's own fetch-on-sight brings back an empty
 * frame: opening the page asks for all of it again. So a month of classes cost
 * some ninety requests that saved nothing. A pointer resting on a link, a
 * finger going down on it or keyboard focus fetches the whole page and its
 * scripts instead, and opening it then waits for neither. What is fetched ahead
 * holds no studio data, only the page's frame; the page reads its data when it
 * opens, as ever. It is kept for `staleTimes.static` (`next.config.ts`).
 */
export function Link({
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
  onTouchStart,
  ...props
}: Omit<ComponentProps<typeof NextLink>, "prefetch">) {
  const [wanted, setWanted] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const start = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setWanted(true), INTENT_MS);
  };
  const stop = () => {
    clearTimeout(timer.current);
    setWanted(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <NextLink
      {...props}
      prefetch={wanted}
      onMouseEnter={(e) => {
        start();
        onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        stop();
        onMouseLeave?.(e);
      }}
      onFocus={(e) => {
        start();
        onFocus?.(e);
      }}
      onBlur={(e) => {
        stop();
        onBlur?.(e);
      }}
      onTouchStart={(e) => {
        clearTimeout(timer.current);
        setWanted(true);
        onTouchStart?.(e);
      }}
    />
  );
}
