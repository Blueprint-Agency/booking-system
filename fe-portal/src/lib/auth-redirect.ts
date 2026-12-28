import { portalHomePath } from "./super-portal";

/**
 * Where a signed-in user landing on /login should be sent instead. Returns
 * null when the page should be left alone.
 *
 * `next` is only honoured for internal paths that aren't /login itself, so a
 * crafted ?next= can't open-redirect or loop.
 *
 * The fallback depends on the hostname rather than being fixed, because one
 * deployment serves two products: `/admin` does not exist on the super portal's
 * hostname, so defaulting to it there sends the user out of the app they just
 * signed in to.
 *
 * One caller: the login form. On both products the session is a bearer token in
 * the page's own storage (`lib/portal-auth.ts`), which the edge never sees, so
 * the form is the whole of this guard.
 */
const LOGIN_PAGE = /^\/login(\/|$)/;

/** Stands in for this app's own origin while a `next` is resolved. Reserved, so no real host is it. */
const BASE = "https://app.invalid";

/**
 * The `?next=` on the login page, when it is safe to send someone to it.
 *
 * It is resolved the way a browser resolves it, and both rules are applied to
 * the result, never to the text as written. The path handed back must itself
 * resolve to this origin: one that begins with two slashes names a host.
 */
export function safeNextPath(params: URLSearchParams): string | null {
  const next = params.get("next");
  if (!next?.startsWith("/")) return null;
  try {
    const { origin, pathname, search, hash } = new URL(next, BASE);
    if (origin !== BASE || pathname.startsWith("//")) return null;
    // Throws on a malformed escape, which is no page of ours either.
    if (LOGIN_PAGE.test(decodeURIComponent(pathname))) return null;
    return `${pathname}${search}${hash}`;
  } catch {
    return null;
  }
}

/**
 * The rule, for a client component that holds `pathname` and `searchParams`.
 *
 * `superPortal` is passed rather than read, because the hostname is the one
 * input a client component cannot have during the server render.
 */
export function signedInRedirectTarget(
  pathname: string,
  params: URLSearchParams,
  superPortal: boolean,
): string | null {
  if (!LOGIN_PAGE.test(pathname)) return null;
  return safeNextPath(params) ?? portalHomePath(superPortal);
}
