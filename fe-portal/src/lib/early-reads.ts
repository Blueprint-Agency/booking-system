/**
 * The reads a page is certain to make, sent before the page is there to make
 * them: with the document when the portal is opened (`earlyReadsScript`, an
 * inline script (`app/layout.tsx`), while the page's own are still on their way),
 * and with the click when a link is followed (`sendEarlyReads`). Which page
 * reads what is `page-reads.ts`.
 *
 * The API clients (`api-request.ts`, `portal-auth.ts`) send everything through
 * `fetchFromApi`: the page's GET of such a URL is handed the answer already on
 * its way, and every later one goes to the backend as usual. Status, refusals
 * and sign-outs are handled by those clients exactly as for a request of their
 * own, so an answer nobody asks for does nothing.
 *
 * **Nothing is cached.** An answer is asked for because this page is opening,
 * is handed out once, only to the page it was asked for and only to a caller
 * sending the same session token. A write, a change of location, a sign-in or
 * sign-out and the next page all drop what is left. What a click asked for may be
 * at most two seconds old when its page uses it; the page itself would have asked
 * that much later. A read listed in `page-reads.ts` that its page stops making
 * costs a wasted request, and one missing there is only later. fe-client has its
 * own copy of the idea (the apps share no code).
 *
 * No `@/` imports and no others that matter: every page loads this.
 */
import { maintenanceMessage } from "./maintenance";

/** Where a studio's hostname keeps its session token (`portal-auth.ts`). */
export const STAFF_TOKEN_KEY = "rt.staff.session";

/** The active location's id, remembered by this browser (`workspace-context.tsx`). */
export const STORAGE_KEY_LOC = "rt.activeLocationId";

/** "1" when the studio has more than one location, "0" when it has one (`workspace-context.tsx`). */
export const STORAGE_KEY_SEVERAL = "rt.severalLocations";

/** Where the tab keeps whether an instructor is on My schedule or the Full studio schedule. */
export const SCHEDULE_SCOPE_KEY = "instructor-schedule-scope";

/** How long an early read waits for the backend: as long as the page's own would (`DEFAULT_API_TIMEOUT_MS`, `api-request.ts`). */
const DEADLINE_MS = 15_000;
/**
 * How long after the document sent a read the page may still use it: a slow
 * phone's scripts take that long. A change somebody else makes meanwhile is
 * missed until the page next reads; that is accepted.
 */
const OPENED_FOR_MS = 15_000;
/**
 * The same for a read sent by a click. Short, because the page's code is most
 * often here already; where it is not, staff are still on the page before while
 * somebody else may change what was read. Past this, the page asks for itself.
 */
const FOLLOWED_FOR_MS = 2_000;

/**
 * A path and query under the API's base, as the page's own call spells it.
 * `{location}` is the active location; `{several}` the same, or no query at all
 * where the studio has a single one. A triple is for a timetable opened at no
 * particular day: unless the tab remembers one under the first, a phone reads
 * the second and a wider screen the third.
 */
export type EarlyUrl = string | [storedUnder: string, phone: string, wide: string];

interface EarlyRead {
  auth: string;
  /** When it is too old to use. */
  until: number;
  /** The path of the page that will ask, or null for a read any page makes. */
  page: string | null;
  response: Promise<Response>;
}

interface EarlyReads {
  /** By the whole URL. */
  reads: Record<string, EarlyRead | undefined>;
  /** `useFor`: how many milliseconds the answers may be used for. */
  send(shell: EarlyUrl[], page: EarlyUrl[], path: string, useFor: number): void;
}

declare global {
  interface Window {
    __earlyReads?: EarlyReads;
    __appStarted?: boolean;
  }
}

/**
 * The script, for one page of one studio. It sends nothing without a session.
 *
 * The whole answer is read before it counts as one, so a connection lost
 * halfway through the body is a failed read, not half an answer.
 *
 * `warnUnread` (development only) names in the console the reads no page has
 * picked up 15 seconds after the load: `page-reads.ts` has drifted from the page.
 */
export function earlyReadsScript({
  apiBaseUrl,
  slug,
  shell,
  page,
  warnUnread = false,
}: {
  apiBaseUrl: string;
  slug: string;
  /** What every page reads. */
  shell: EarlyUrl[];
  /** What the page being opened reads. */
  page: EarlyUrl[];
  warnUnread?: boolean;
}): string {
  // `<` cannot end the script element from inside a string.
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
  return `(function(){try{var E=window.__earlyReads={reads:{},send:send};
function kept(s,k){try{return window[s].getItem(k)}catch(e){return null}}
function fill(u){
if(typeof u!=="string"){if(kept("sessionStorage",u[0]))return null;u=window.matchMedia("(max-width: 639px)").matches?u[1]:u[2]}
if(u.indexOf("/portal/instructor/schedule?")===0&&kept("sessionStorage",${json(SCHEDULE_SCOPE_KEY)})==="studio")return null;
if(u.indexOf("{several}")>=0){var n=kept("localStorage",${json(STORAGE_KEY_SEVERAL)});if(!n)return null;if(n==="0")return u.split("?")[0]}
if(u.indexOf("{")>=0){var l=kept("localStorage",${json(STORAGE_KEY_LOC)});if(!l)return null;u=u.replace(/\\{\\w+\\}/,encodeURIComponent(l))}
return u}
function send(shell,page,path,useFor){var t=kept("localStorage",${json(STAFF_TOKEN_KEY)}),r=E.reads={};if(!t)return;
function one(u,p){u=fill(u);if(u===null)return;u=${json(apiBaseUrl)}+u;if(r[u])return;
var f=fetch(u,{headers:{Accept:"application/json",Authorization:"Bearer "+t,"X-Tenant-Slug":${json(slug)}},credentials:"omit",cache:"no-store",signal:AbortSignal.timeout(${DEADLINE_MS})}).then(function(s){return s.arrayBuffer().then(function(d){return new Response(d.byteLength?d:null,{status:s.status,statusText:s.statusText,headers:s.headers})})});
f.catch(function(){});r[u]={auth:"Bearer "+t,until:Date.now()+useFor,page:p,response:f}}
shell.forEach(function(u){one(u,null)});page.forEach(function(u){one(u,path)})}
if(!window.__appStarted)send(${json(shell)},${json(page)},location.pathname,${OPENED_FOR_MS})${warnUnread ? WARN_UNREAD : ""}}catch(e){}})()`;
}

/** The app is running, and asks for itself: a script that only now gets its turn has nothing to send. */
export function noteAppStarted(): void {
  window.__appStarted = true;
}

const WARN_UNREAD = `;window.addEventListener("load",function(){setTimeout(function(){var l=Object.keys(E.reads);if(l.length)console.warn("[early-reads] sent early, read by nobody (lib/page-reads.ts):",l)},15000)})`;

/** Writes still on their way. */
let writing = 0;

/**
 * Send what the page at `path` reads, as its link is followed. Not while a
 * write is under way: the answers could be from before it.
 */
export function sendEarlyReads(page: EarlyUrl[], path: string): void {
  if (typeof window === "undefined" || writing > 0) return;
  window.__earlyReads?.send([], page, path, FOLLOWED_FOR_MS);
}

/**
 * Forget every answer nobody has picked up yet: what they say may no longer be
 * so, because something was written or the session or location changed.
 */
export function dropEarlyReads(): void {
  if (typeof window !== "undefined" && window.__earlyReads) window.__earlyReads.reads = {};
}

/**
 * `fetch` for the API clients: the early answer where there is one, a request
 * of the caller's own otherwise.
 *
 *  - Only an answer that worked is handed on, or one that says something of the
 *    session or the whole platform (`speaksForAll`). For any other refusal, and
 *    for a connection that dropped, the caller's own request is sent: what
 *    failed a moment ago must not be drawn over what works now.
 *  - An early read that ran into its deadline is the caller's own timeout, where
 *    it has one (`timeoutMs`): to ask again would keep staff waiting twice as long
 *    to be told. The session's read has none, and a timeout there reads as signed
 *    out, so it is sent again.
 *  - The caller's `signal` ends the wait, whichever of the two it is for.
 *  - A write drops the early answers left, as it is sent and as it answers:
 *    they are from before it.
 */
export async function fetchFromApi(url: string, init: RequestInit = {}, timeoutMs?: number): Promise<Response> {
  const { signal } = init;
  const send = () =>
    fetch(url, signal || timeoutMs === undefined ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if ((init.method ?? "GET").toUpperCase() !== "GET") {
    dropEarlyReads();
    writing += 1;
    try {
      return await send();
    } finally {
      writing -= 1;
      dropEarlyReads();
    }
  }
  const early = takeEarlyRead(url, init);
  if (!early) return send();
  signal?.throwIfAborted();
  let answer: Response;
  try {
    answer = await (signal
      ? new Promise<Response>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          early.then(resolve, reject);
        })
      : early);
  } catch (err) {
    signal?.throwIfAborted();
    if (timeoutMs !== undefined && err instanceof Error && err.name === "TimeoutError") throw err;
    return send();
  }
  return answer.ok || (await speaksForAll(answer)) ? answer : send();
}

/** The session is over, or the platform is in maintenance: true of every read, and not worth asking twice. */
async function speaksForAll(answer: Response): Promise<boolean> {
  if (answer.status === 401) return true;
  return answer.status === 503 && maintenanceMessage(503, await answer.clone().json().catch(() => null)) !== null;
}

/** The answer already on its way for this exact read, once; null when there is none. */
export function takeEarlyRead(url: string, init: RequestInit = {}): Promise<Response> | null {
  const reads = typeof window === "undefined" ? undefined : window.__earlyReads?.reads;
  const read = reads?.[url];
  if (!reads || !read || (init.method ?? "GET").toUpperCase() !== "GET") return null;
  if (read.page !== null && read.page !== window.location.pathname) return null;
  delete reads[url];
  if (Date.now() > read.until) return null;
  if (new Headers(init.headers).get("authorization") !== read.auth) return null;
  return read.response;
}
