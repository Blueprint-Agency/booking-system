/**
 * "Once the page has what it came for": for work beside the page, which would
 * otherwise reach the backend with the page's own reads and slow them down.
 */
import { onLoadingChange } from "./loading-store";

/** Quiet this long, and the page is taken to be done. Longer than one answer leading to the next read. */
const QUIET_MS = 60;
/** However busy the page stays, the wait ends here. */
const LONGEST_WAIT_MS = 3_000;

/** Requests to the backend still on their way. */
let underWay = 0;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

/** Counts `request` as under way until it settles. */
export async function countRequest<T>(request: Promise<T>): Promise<T> {
  underWay += 1;
  changed();
  try {
    return await request;
  } finally {
    underWay -= 1;
    changed();
  }
}

/**
 * Runs `then` once no request is under way and nothing on the page is loading,
 * or after `LONGEST_WAIT_MS`. Returns what calls it off.
 */
export function whenPageIsQuiet(then: () => void): () => void {
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(quiet);
    clearTimeout(longest);
    listeners.delete(look);
    unsubscribe();
  };
  const run = () => {
    stop();
    then();
  };
  const look = () => {
    clearTimeout(quiet);
    if (underWay === 0 && !loading()) quiet = setTimeout(run, QUIET_MS);
  };
  const longest = setTimeout(run, LONGEST_WAIT_MS);
  listeners.add(look);
  const { unsubscribe, loading } = onLoadingChange(look);
  look();
  return stop;
}