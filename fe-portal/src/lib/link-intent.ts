/**
 * Tells somebody about to open a link from somebody passing over it: a pointer
 * or a finger that stays, or keyboard focus, for `INTENT_MS`. `Link`
 * (`components/ui/link.tsx`) fetches the page ahead when it says so.
 *
 * No React and no DOM, so `node --test` can load it.
 */

/** How long the pointer or finger rests on a link before its page is fetched, so crossing a timetable or scrolling a list fetches nothing. */
export const INTENT_MS = 80;

/** Whether this browser was asked to save data. One that cannot say (Safari, Firefox) is taken not to be. */
export function savesData(): boolean {
  if (typeof navigator === "undefined") return false;
  return (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true;
}

export interface LinkIntent {
  /** The pointer came over the link, a finger went down on it, or it took focus. */
  arrive: () => void;
  /** It left, the finger moved off to scroll or was lifted, or focus went elsewhere. */
  leave: () => void;
  /** The link was followed: the page is being opened, so there is nothing left to fetch ahead. */
  follow: () => void;
  /** The link is gone from the page. */
  stop: () => void;
}

export function linkIntent(onWanted: (wanted: boolean) => void): LinkIntent {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearTimeout(timer);
  return {
    arrive: () => {
      stop();
      timer = setTimeout(() => onWanted(true), INTENT_MS);
    },
    leave: () => {
      stop();
      onWanted(false);
    },
    follow: stop,
    stop,
  };
}
