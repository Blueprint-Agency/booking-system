/**
 * The reads a page is certain to make, sent while its scripts are still on
 * their way instead of after they have run.
 *
 * `earlyReadsScript` is an inline `<head>` script (`app/layout.tsx`). It sends
 * the reads listed below for the address being opened and leaves the answers on
 * `window`. The API clients (`api-request.ts`, `api-url.ts`, `member-auth.ts`)
 * ask `takeEarlyRead` before each GET: the first call for that URL is handed
 * the answer already on its way, and every later one goes to the backend as
 * usual. Status, refusals, sign-outs and failures are handled by those clients
 * exactly as for a request of their own.
 *
 * Nothing is stored or shared: an answer belongs to one page load of one
 * hostname, is handed out once, and only to a caller sending the same session
 * token. A read listed here that a page stops making costs one wasted request;
 * one missing here is only later, never wrong.
 *
 * No `@/` imports, so `node --test` can load it.
 */

/** Where this hostname keeps its session token (`member-auth.ts`). */
export const TOKEN_KEY = "rt.client.session";

/** An answer older than this is dropped, and the read sent again. */
const MAX_AGE_MS = 15_000;

interface EarlyRead {
  /** The `Authorization` it was sent with, or null. */
  auth: string | null;
  at: number;
  response: Promise<Response>;
}

declare global {
  interface Window {
    __earlyReads?: Record<string, EarlyRead | undefined>;
  }
}

/** The next booking's ticket (`components/account/coming-up.tsx`). */
const COMING_UP = ["/me/bookings/upcoming", "/me/bookings/past", "/me/pt-sessions", "/me/workshop-bookings"];
const OWED = ["/me/paynow", "/me/purchases/open", "/me/checkout/options"];

/**
 * What each address reads, as `[pattern, everyone, signed-in members]`. The
 * pattern is matched against the path and query. Reads whose query is worked
 * out from another read (the class list, an Entity's packages) are not here.
 */
const READS: [pattern: string, everyone: string[], members: string[]][] = [
  ["^/(?!impersonate)", ["/public/entities"], []],
  // Not the sign-in pages, which send a signed-in member on, nor the payment
  // return, which changes what the member holds before it reads it.
  ["^/(?!impersonate|login|register|set-password|booking/)", [], ["/me", "/me/packages"]],
  ["^/(\\?|$)", ["/public/locations", "/public/cancellation-policy"], ["/me/class-packages", ...COMING_UP]],
  ["^/packages(/|\\?|$)", ["/public/online-payments"], []],
  ["^/workshops(\\?|$)", [], ["/me/workshops"]],
  [
    "^/checkout\\?(.*&)?package=",
    ["/public/packages", "/public/locations", "/public/online-payments", "/public/instructors"],
    ["/me/checkout/options", "/me/billing-details"],
  ],
  ["^/account(\\?|$)", ["/public/cancellation-policy"], [...COMING_UP, ...OWED]],
  [
    "^/account/bookings(\\?|$)",
    ["/public/cancellation-policy"],
    [...COMING_UP, "/me/bookings/cancelled", "/me/corporate-requests", "/me/waitlist"],
  ],
  ["^/account/packages(\\?|$)", ["/public/locations"], OWED],
  ["^/account/profile(\\?|$)", [], ["/me/cards"]],
];

/**
 * The script, for one studio's page. An impersonated session is left alone: its
 * calls need the grant as well (`impersonation-handoff.ts`).
 *
 * The whole answer is read before it counts as one, so a connection lost
 * halfway through the body is a failed read, not half an answer.
 *
 * `warnUnread` (development only) names in the console the reads no page has
 * picked up 15 seconds after the load: the list above has drifted from the page.
 */
export function earlyReadsScript({
  apiBaseUrl,
  slug,
  warnUnread = false,
}: {
  apiBaseUrl: string;
  slug: string;
  warnUnread?: boolean;
}): string {
  // `<` cannot end the script element from inside a string.
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
  return `(function(){try{var b=${json(apiBaseUrl)},t=localStorage.getItem(${json(TOKEN_KEY)}),p=location.pathname+location.search,r=window.__earlyReads={};if(/(^|;\\s*)__imp_grant=/.test(document.cookie))return;function g(u,m){u=b+u;if(r[u])return;var h={Accept:"application/json","X-Tenant-Slug":${json(slug)}},a=m?"Bearer "+t:null;if(a)h.Authorization=a;var f=fetch(u,{headers:h,credentials:"omit",signal:AbortSignal.timeout(${MAX_AGE_MS})}).then(function(s){return s.arrayBuffer().then(function(d){return new Response(d.byteLength?d:null,{status:s.status,statusText:s.statusText,headers:s.headers})})});f.catch(function(){});r[u]={auth:a,at:Date.now(),response:f}}if(t)g("/auth/client/get-session",1);${json(
    READS,
  )}.forEach(function(x){if(!new RegExp(x[0]).test(p))return;x[1].forEach(function(u){g(u)});if(t)x[2].forEach(function(u){g(u,1)})})${warnUnread ? WARN_UNREAD : ""}}catch(e){}})()`;
}

const WARN_UNREAD = `;window.addEventListener("load",function(){setTimeout(function(){var l=Object.keys(window.__earlyReads||{});if(l.length)console.warn("[early-reads] sent early, read by nobody (lib/early-reads.ts):",l)},15000)})`;

/**
 * Forget every answer nobody has picked up yet: what they say may no longer be
 * so, because something was written or the session changed.
 */
export function dropEarlyReads(): void {
  if (typeof window !== "undefined") window.__earlyReads = undefined;
}

/**
 * `fetch` for the API clients: the early answer where there is one, a request
 * of the caller's own otherwise.
 *
 *  - Any HTTP answer, whatever its status, is the answer. An early read that
 *    got none (the connection dropped, or it ran into its deadline) is no
 *    answer at all: the caller's request is sent then, with the whole of
 *    `timeoutMs` ahead of it. So a caller that asks late is never left with
 *    what remained of the early read's deadline.
 *  - The caller's `signal` ends the wait, whichever of the two it is for.
 *  - A write drops the early answers left: they are from before it.
 */
export async function fetchFromApi(url: string, init: RequestInit = {}, timeoutMs?: number): Promise<Response> {
  const { signal } = init;
  const send = () =>
    fetch(url, signal || timeoutMs === undefined ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if ((init.method ?? "GET").toUpperCase() !== "GET") {
    dropEarlyReads();
    return send();
  }
  const early = takeEarlyRead(url, init);
  if (!early) return send();
  signal?.throwIfAborted();
  try {
    if (!signal) return await early;
    return await new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      early.then(resolve, reject);
    });
  } catch {
    signal?.throwIfAborted();
    return send();
  }
}

/** The answer already on its way for this exact read, once; null when there is none. */
export function takeEarlyRead(url: string, init: RequestInit = {}): Promise<Response> | null {
  const reads = typeof window === "undefined" ? undefined : window.__earlyReads;
  const read = reads?.[url];
  if (!reads || !read || (init.method ?? "GET").toUpperCase() !== "GET") return null;
  delete reads[url];
  if (Date.now() - read.at > MAX_AGE_MS) return null;
  if (new Headers(init.headers).get("authorization") !== read.auth) return null;
  return read.response;
}
