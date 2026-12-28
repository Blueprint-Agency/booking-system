/**
 * Where a member moves between the auth pages and the rest of the app.
 *
 * Both directions are asked on the client. The session is a bearer token in the
 * page's own storage (`lib/member-auth.ts`), which the edge never sees, so the
 * pages are the whole of the guard:
 *
 *  - a signed-in member landing on /login or /register is sent where they were
 *    headed (`signedInRedirectTarget`); and
 *  - a signed-out visitor to a member page is sent to /login with that page as
 *    its `next` (`signInPathFor`).
 *
 * `next` is only honoured for internal paths that aren't themselves auth pages,
 * so a crafted ?next= can't open-redirect or loop.
 */
const AUTH_PAGE = /^\/(login|register)(\/|$)/;

/** Stands in for this app's own origin while a `next` is resolved. Reserved, so no real host is it. */
const BASE = "https://app.invalid";

/**
 * The `?next=` on an auth page, when it is safe to send someone to it.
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
    if (AUTH_PAGE.test(decodeURIComponent(pathname))) return null;
    return `${pathname}${search}${hash}`;
  } catch {
    return null;
  }
}

/** The rule, for a client component that holds `pathname` and `searchParams`. */
export function signedInRedirectTarget(
  pathname: string,
  params: URLSearchParams,
): string | null {
  if (!AUTH_PAGE.test(pathname)) return null;
  return safeNextPath(params) ?? "/";
}

/** The sign-in page for a signed-out visitor to `pathname` (with its `search`). */
export function signInPathFor(pathname: string, search: string): string {
  const params = new URLSearchParams({ next: `${pathname}${search}` });
  return `/login?${params.toString()}`;
}

/**
 * The top bar's Log in and Sign up, bringing the visitor back to `pathname`
 * afterwards. Home and the auth pages carry no `next`: home is where a
 * sign-in lands anyway, and an auth page is never a `next`.
 */
export function authLinksFor(pathname: string): { login: string; register: string } {
  if (pathname === "/" || AUTH_PAGE.test(pathname)) return { login: "/login", register: "/register" };
  const next = new URLSearchParams({ next: pathname }).toString();
  return { login: `/login?${next}`, register: `/register?${next}` };
}
