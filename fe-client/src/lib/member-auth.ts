"use client";
/**
 * The member's session: a Better Auth session from the `client` pool,
 * held as a bearer token.
 *
 * **A bearer token, per origin.** The API is on another host, so a session
 * cookie would be the API's, shared by every studio's member app in the browser
 * — exactly the "signed in at A, therefore at B" the per-studio session claim
 * exists to rule out. So every call here goes out with `credentials: "omit"`,
 * the token comes back in `set-auth-token`, and it is kept in this hostname's
 * own `localStorage`. Studio B's app never holds studio A's token.
 *
 * Every call names its studio with `X-Tenant-Slug`: the backend runs the pool
 * inside the Tenant the hostname resolved to, mails the code in that studio's
 * name and stamps the new session with it.
 *
 * Nothing here gates a page. The edge never sees the token, so the pages that
 * need a member (the account shell, checkout) ask `useMemberSession` and send a
 * signed-out visitor to `/login`.
 */
import { createAuthClient } from "better-auth/react";
import { emailOTPClient } from "better-auth/client/plugins";
import { DEFAULT_API_TIMEOUT_MS } from "@/lib/api-request";
import { getApiBaseUrl } from "@/lib/api-url";
import { TOKEN_KEY, dropEarlyReads, fetchFromApi } from "@/lib/early-reads";
import {
  DROP_GRANT_COOKIE,
  IMPERSONATION_GRANT_HEADER,
  grantCookie,
  type ImpersonationHandoff,
} from "@/lib/impersonation-handoff";
import { bearerToken, onSessionExpired } from "@/lib/session-expiry";
import { noteMaintenance } from "@/lib/maintenance";
import { noteStudioRefusal } from "@/lib/studio-refusal";
import { clearTelemetryUser } from "@/lib/telemetry";
import { tenantRequestHeaders } from "@/lib/tenant-host";
import { memberSessionReadError, memberSessionView, type MemberSessionView } from "@/lib/member-session-view";
import { useHydrated } from "@/lib/use-hydrated";

const TOKEN_HEADER = "set-auth-token";

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    // Storage blocked (a locked-down browser profile): no session survives a
    // reload, but signing in still works for the life of the tab.
    return null;
  }
}

let memoryToken: string | null = null;

/** The session token this hostname holds, or null when signed out. */
export function readMemberToken(): string | null {
  return storage()?.getItem(TOKEN_KEY) ?? memoryToken;
}

/**
 * The session a token names. The backend hands one out bare (an impersonation)
 * or as `<session>.<signature>`, percent-encoded, and either is that session.
 */
function sessionOf(token: string | null): string | null {
  if (!token) return null;
  try {
    return decodeURIComponent(token).split(".")[0]!;
  } catch {
    return token;
  }
}

function dropGrant() {
  if (typeof document !== "undefined") document.cookie = DROP_GRANT_COOKIE;
}

/**
 * Every change of session comes through here, and an impersonation grant ends
 * with the session it was handed over with: the backend refuses any other
 * session that sends it.
 */
function storeMemberToken(token: string | null) {
  if (token === null || sessionOf(token) !== sessionOf(readMemberToken())) dropGrant();
  memoryToken = token;
  openingSignedOut = false;
  dropEarlyReads();
  const store = storage();
  if (!store) return;
  if (token) store.setItem(TOKEN_KEY, token);
  else store.removeItem(TOKEN_KEY);
}

/** The `getToken` the member API client takes (`lib/api.ts`). */
export async function getMemberToken(): Promise<string | null> {
  return readMemberToken();
}

const AUTH_BASE_URL = `${getApiBaseUrl()}/auth/client`;

/**
 * True while the page is opening and this browser has held no token on it. The
 * session store may ask more than once then (it lets go and asks again when a
 * slow phone takes over a second to hydrate). Coming back to the tab or back
 * online is a new look at the backend, which may be in maintenance by then.
 */
let openingSignedOut = true;
if (typeof window !== "undefined") {
  const opened = () => {
    openingSignedOut = false;
  };
  document.addEventListener("visibilitychange", opened, { capture: true, once: true });
  window.addEventListener("online", opened, { capture: true, once: true });
}

/**
 * The auth client's `fetch`. A session read with no token to send, as the page
 * opens, is answered here as the backend would answer it: nobody is signed in,
 * and what waits on that (the schedule's class list) need not wait a round trip
 * for it. Every other call is sent.
 */
const authFetch: typeof fetch = (input, init) => {
  const url = String(input);
  if (openingSignedOut && url === `${AUTH_BASE_URL}/get-session` && !new Headers(init?.headers).has("authorization")) {
    return Promise.resolve(new Response("null", { headers: { "Content-Type": "application/json" } }));
  }
  return fetchFromApi(url, init);
};

export const memberAuth = createAuthClient({
  baseURL: AUTH_BASE_URL,
  fetchOptions: {
    customFetchImpl: authFetch,
    credentials: "omit",
    auth: { type: "Bearer", token: () => readMemberToken() ?? undefined },
    onRequest: (context) => {
      for (const [name, value] of Object.entries(tenantRequestHeaders())) {
        context.headers.set(name, value);
      }
      return context;
    },
    onResponse: ({ response }) => {
      const token = response.headers.get(TOKEN_HEADER);
      if (token) storeMemberToken(token);
    },
    // An ended session is not refused here: the read answers `null`. Its grant
    // ends with it, unless this browser has moved on to another session since.
    onSuccess: ({ data, request }) => {
      const sent = bearerToken(new Headers(request.headers)) ?? null;
      if (data === null && String(request.url).endsWith("/get-session") && sent === readMemberToken()) dropGrant();
    },
    // Better Auth spreads the refusal's body into `error`.
    onError: ({ response, error }) => {
      noteStudioRefusal(response.status, error, readMemberToken() ?? undefined);
      noteMaintenance(response.status, error);
    },
  },
  plugins: [emailOTPClient()],
});

/**
 * Adopt a session issued outside the auth client — registration answers with
 * one (`POST /public/members/register`) — and tell the session store about it.
 */
export function adoptMemberSession(token: string): void {
  storeMemberToken(token);
  memberAuth.$store.notify("$sessionSignal");
}

/**
 * Adopt the session a studio admin was handed to act as a member, if that is
 * what it is. Returns false, with this browser's own session untouched, unless
 * the backend says so.
 *
 * The backend answers `/me` with both only for an impersonation session sent
 * with its own grant: a grant on an ordinary session is refused
 * (`be/src/middleware/client-impersonation.ts`), so a success is the proof. The
 * call is a bare `fetch`: the API clients would send the grant this browser
 * already holds, and would act on a refusal as if it were about the session here.
 */
export async function adoptImpersonation({ token, grant }: ImpersonationHandoff): Promise<boolean> {
  try {
    const res = await fetch(`${getApiBaseUrl()}/me`, {
      headers: {
        Accept: "application/json",
        ...tenantRequestHeaders(),
        Authorization: `Bearer ${token}`,
        [IMPERSONATION_GRANT_HEADER]: grant,
      },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(DEFAULT_API_TIMEOUT_MS),
    });
    if (!res.ok) return false;
  } catch {
    return false;
  }
  storeMemberToken(token);
  document.cookie = grantCookie(grant, window.location.protocol);
  memberAuth.$store.notify("$sessionSignal");
  return true;
}

/**
 * Sign out: end the session on the backend, and forget the token whatever the
 * backend said — a sign-out that fails offline must still leave this browser
 * signed out.
 */
export async function signOutMember(): Promise<void> {
  try {
    await memberAuth.signOut();
  } finally {
    storeMemberToken(null);
    clearTelemetryUser();
    // The session atom re-reads on sign-out, but only when the call succeeded.
    memberAuth.$store.notify("$sessionSignal");
  }
}

/**
 * The backend refused this hostname's token (a 401 on a signed-in call, or a
 * 403 `tenant_mismatch` for another studio's session, `studio-gate.tsx`): the
 * session is no good here, so there is nothing to sign out of.
 * Forget the token and let the session store re-read — the member reads as
 * signed out, and the pages that need one send them to `/login`.
 */
export function handleExpiredSession(sentToken?: string): void {
  const current = readMemberToken();
  if (!current) return;
  // A late 401 for a token this browser has since replaced (the member signed
  // in again while it was in flight) says nothing about the new session.
  if (sentToken !== undefined && sentToken !== current) return;
  storeMemberToken(null);
  clearTelemetryUser();
  memberAuth.$store.notify("$sessionSignal");
}

onSessionExpired(handleExpiredSession);

export type { MemberSession } from "@/lib/member-session-view";

/**
 * The signed-in session, from Better Auth's own session store. Reads as not
 * loaded until hydration is done, so the hydrating render matches the server's
 * — see `memberSessionView`.
 *
 * When the app could not find out whether this browser is signed in (the read
 * failed and a token is held) this throws, during render, to the route's error
 * boundary — as a failed read does (`failed-read.ts`). Every page that draws
 * from who is signed in then shows the error page, never the sign-in page or a
 * signed-out version of itself. `recheckMemberSession` is what Try again runs.
 */
export function useMemberSession(): MemberSessionView {
  const view = useMemberSessionQuiet();
  if (view.failure !== undefined) throw memberSessionReadError(view.failure);
  return view;
}

/**
 * The same, without throwing: for the one consumer outside the route boundary
 * (telemetry identification in the root layout), which draws nothing and must
 * not take the whole app down with a failed read.
 */
export function useMemberSessionQuiet(): MemberSessionView {
  const store = memberAuth.useSession();
  const hydrated = useHydrated();
  return memberSessionView(hydrated, store, hydrated && readMemberToken() !== null);
}

/**
 * Ask the backend about the session again, and settle once it has answered.
 * The store keeps a failed first read until something re-reads it, so Try again
 * on the error page re-reads before the page re-renders: otherwise the page
 * would read the old failure and throw again at once. The token is never
 * cleared here.
 */
export async function recheckMemberSession(): Promise<void> {
  const { error, refetch } = memberAuth.$store.atoms.session.get() as {
    error?: unknown;
    refetch?: () => Promise<void>;
  };
  if (error == null || !refetch) return;
  await refetch();
}
