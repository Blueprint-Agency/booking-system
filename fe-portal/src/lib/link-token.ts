/**
 * The one-time token a mailed link carries in its query string: an invitation,
 * a new sign-in email to confirm, a password reset.
 *
 * Holding it is the whole proof of who is asking, so it does not stay in the
 * address bar, where history, a screenshot or a copied address would keep it.
 * The page takes it, and it moves to this tab's `sessionStorage`: a reload still
 * finds it, another tab does not, and closing the tab ends it. It is dropped
 * once it is spent.
 *
 * `use-link-token.ts` is the hook a page uses. fe-client has its own copy.
 */

export interface LinkTokenOptions {
  /**
   * For a page people also open without a link (`/login`): a kept token counts
   * only when the tab was reloaded on it or restored to it. Opened afresh, the
   * page is itself.
   */
  onlyOnReload?: boolean;
}

/** Per page as well as per name: a token is for the page its link opened. */
const keyOf = (param: string, pathname = window.location.pathname) => `rt.link:${pathname}:${param}`;

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    // Blocked by the browser profile. The address then keeps the token.
    return null;
  }
}

function read(param: string): string | null {
  try {
    return storage()?.getItem(keyOf(param)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Is this the page the tab was already on: reloaded, come back to, or restored
 * after the browser dropped a tab in the background (`back_forward`)?
 */
function returnedTo(): boolean {
  const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return entry !== undefined && entry.type !== "navigate";
}

/** The token this page was opened with, or the one a reload left behind. A link that came back as refused has none. */
export function takeLinkToken(param: string, { onlyOnReload = false }: LinkTokenOptions = {}): string | null {
  const search = new URLSearchParams(window.location.search);
  const token = search.get(param);
  if (token) {
    try {
      storage()?.setItem(keyOf(param), token);
    } catch {
      // Storage full: as if blocked.
    }
    return token;
  }
  if (search.has("error") || (onlyOnReload && !returnedTo())) forgetLinkToken(param);
  return read(param);
}

/** Take the token out of the address bar, once it is safely kept. */
export function hideLinkToken(param: string): void {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  if (!params.has(param) || read(param) !== params.get(param)) return;
  params.delete(param);
  const rest = params.toString();
  window.history.replaceState(null, "", `${pathname}${rest ? `?${rest}` : ""}${hash}`);
}

/** The token is spent, or no longer wanted: this page's, or that of the page just left. */
export function forgetLinkToken(param: string, pathname?: string): void {
  try {
    storage()?.removeItem(keyOf(param, pathname));
  } catch {
    // Nothing was kept.
  }
}
