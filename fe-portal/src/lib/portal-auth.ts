"use client";
/**
 * The portal's session: a Better Auth session, held as a bearer token — on a
 * studio's portal from the `staff` pool, on the super portal from the
 * `platform` pool. `lib/auth-pool.ts` picks the pool by hostname.
 *
 * **A bearer token, per origin.** The API is on another host, so a session
 * cookie would be the API's, shared by every portal in the browser — exactly
 * the "signed in at A, therefore at B" the per-studio session claim exists to
 * rule out. So every call here goes out with `credentials: "omit"`, the token
 * comes back in `set-auth-token`, and it is kept in this hostname's own
 * `localStorage`. Studio B's portal never holds studio A's token, and the super
 * portal never holds either — so signing out of one leaves the others signed in.
 *
 * **The second factor rides a header too.** A correct password that owes one
 * leaves a short-lived challenge the verify step needs; the backend hands it
 * back in `set-two-factor-challenge` rather than as a cookie
 * (`be/src/services/auth/two-factor-challenge.ts`), and it is kept in memory
 * only, for the length of the sign-in.
 *
 * A studio's calls name their studio with `X-Tenant-Slug`: the backend runs the
 * staff pool inside the Tenant the hostname resolved to, and stamps a new
 * session with it. The super portal's hostname names no studio, so its calls
 * carry none and its sessions carry no Tenant.
 */
import { useSyncExternalStore } from "react";
import { createAuthClient } from "better-auth/react";
import { twoFactorClient } from "better-auth/client/plugins";
import { apiStart } from "@/lib/api";
import { getApiBaseUrl } from "@/lib/api-url";
import { portalAuthBasePath, portalAuthPool } from "@/lib/auth-pool";
import { noteMaintenance } from "@/lib/maintenance";
import { onSessionExpired } from "@/lib/session-expiry";
import { clearTelemetryUser } from "@/lib/telemetry";
import { tenantRequestHeaders } from "@/lib/tenant-host";

/**
 * The pool this page signs in on. Read once, from the page's own hostname: the
 * module is evaluated per page load in the browser, and a server render makes
 * no auth call (the session hook is pending until the client asks).
 */
const host = typeof window === "undefined" ? null : window.location.host;
const pool = portalAuthPool(host);

/** Where this hostname keeps its session token. */
const TOKEN_KEY = `rt.${pool}.session`;

const TOKEN_HEADER = "set-auth-token";
const CHALLENGE_RESPONSE_HEADER = "set-two-factor-challenge";
const CHALLENGE_REQUEST_HEADER = "X-Two-Factor-Challenge";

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
let challenge: string | null = null;

/** The session token this hostname holds, or null when signed out. */
function readPortalToken(): string | null {
  return storage()?.getItem(TOKEN_KEY) ?? memoryToken;
}

function storePortalToken(token: string | null) {
  memoryToken = token;
  const store = storage();
  if (!store) return;
  if (token) store.setItem(TOKEN_KEY, token);
  else store.removeItem(TOKEN_KEY);
}

/** The `getToken` the portal's API client takes (`lib/api.ts`). */
export async function getPortalToken(): Promise<string | null> {
  return readPortalToken();
}

export const portalAuth = createAuthClient({
  baseURL: `${getApiBaseUrl()}${portalAuthBasePath(host)}`,
  fetchOptions: {
    credentials: "omit",
    auth: { type: "Bearer", token: () => readPortalToken() ?? undefined },
    onRequest: context => {
      for (const [name, value] of Object.entries(tenantRequestHeaders())) {
        context.headers.set(name, value);
      }
      if (challenge) context.headers.set(CHALLENGE_REQUEST_HEADER, challenge);
      return context;
    },
    onResponse: ({ response }) => {
      const token = response.headers.get(TOKEN_HEADER);
      if (token) {
        storePortalToken(token);
        // A session exists now, so whatever challenge led here is spent.
        challenge = null;
      }
      const issued = response.headers.get(CHALLENGE_RESPONSE_HEADER);
      if (issued) {
        challenge = issued;
        // A challenge means there is no session yet, so any token still held is
        // a dead one — and the backend ignores a challenge sent beside a token.
        storePortalToken(null);
      }
    },
    // Better Auth spreads the refusal's body into `error`. The super portal's
    // pool is never closed by maintenance, so this only ever fires on a studio's.
    onError: ({ response, error }) => {
      noteMaintenance(response.status, error);
    },
  },
  plugins: [twoFactorClient()],
});

/** The pages behind `WorkspaceProvider`, which all wait for `/portal/auth/me`. */
const STAFF_PAGE = /^\/(admin|instructor)(\/|$)/;
/** An answer read ahead is used only by the page load it was sent for. */
const READ_AHEAD_FOR_MS = 15_000;

/** Better Auth's session store, which its types leave open. A read already on its way is shared, never repeated. */
interface SessionAtom {
  listen: (listener: () => void) => () => void;
  get: () => { refetch: () => Promise<void> };
}

let meAhead: { token: string; sentAt: number; read: () => Promise<unknown> } | null = null;

/**
 * Starts the two reads every signed-in page waits for, from
 * `instrumentation-client.ts`, before React has drawn anything: who the session
 * is, and on a studio's pages the staff member. They used to go out one after
 * the other once the page was up, so each page opened a whole round trip later.
 *
 * It only sends. The session lands in Better Auth's store, which asks once
 * however many are listening. The staff member's answer waits for
 * `WorkspaceProvider`, which takes it (`takeMeAhead`) after checking that the
 * session is this studio's, and acts on a refusal then, as it always has.
 */
export function readAhead(): void {
  const session = portalAuth.$store.atoms.session as SessionAtom | undefined;
  // Listening keeps the store alive from here on. Left to itself it would ask
  // from a timer, which on a slow machine fires only once React is done drawing.
  session?.listen(() => {});
  void session?.get().refetch();
  const token = readPortalToken();
  if (pool !== "staff" || !token || !STAFF_PAGE.test(window.location.pathname)) return;
  meAhead = { token, sentAt: Date.now(), read: apiStart("/portal/auth/me", token) };
}

/**
 * The answer to the `/portal/auth/me` sent by `readAhead`, once: null when none
 * was sent, when it is no longer fresh, or when this hostname has since come to
 * hold another session. The caller then asks for itself.
 */
export function takeMeAhead<T>(): Promise<T> | null {
  const ahead = meAhead;
  meAhead = null;
  if (!ahead || ahead.token !== readPortalToken() || Date.now() - ahead.sentAt > READ_AHEAD_FOR_MS) return null;
  return ahead.read() as Promise<T>;
}

/**
 * Sign out: end the session on the backend, and forget the token whatever the
 * backend said — a sign-out that fails offline must still leave this browser
 * signed out, or the button does nothing and the next person inherits the desk.
 */
export async function signOutPortal(): Promise<void> {
  try {
    await portalAuth.signOut();
  } finally {
    storePortalToken(null);
    challenge = null;
    clearTelemetryUser();
    // The session atom re-reads on sign-out, but only when the call succeeded.
    portalAuth.$store.notify("$sessionSignal");
  }
}

/**
 * The backend refused this hostname's token (a 401 on a signed-in call): the
 * session is no good, so there is nothing to sign out of. Forget the token and
 * let the session store re-read. The session reads as signed out, and the
 * studio portal's workspace gate and the super portal's shell each send the
 * person to `/login?next=…`.
 */
export function handleExpiredSession(sentToken?: string): void {
  const current = readPortalToken();
  if (!current) return;
  // A late 401 for a token this browser has since replaced (the person signed
  // in again while it was in flight) says nothing about the new session.
  if (sentToken !== undefined && sentToken !== current) return;
  storePortalToken(null);
  challenge = null;
  clearTelemetryUser();
  portalAuth.$store.notify("$sessionSignal");
}

onSessionExpired(handleExpiredSession);

const subscribeNothing = () => () => {};

/**
 * False while hydrating server HTML, true on every render after it, and true
 * at once for a component first mounted on the client, so a client-side
 * navigation shows no extra spinner frame.
 */
function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
}

/** The session as the portal reads it. */
export interface PortalSession {
  /** The auth user's id — what telemetry tags events with (`lib/telemetry.ts`). */
  userId: string;
  email: string;
  name: string;
  /** The studio stamped on the session at sign-in (`session-tenant.ts`); null on the super portal. */
  claimedTenantId: string | null;
}

/**
 * The signed-in session, from Better Auth's own session store.
 *
 * `isLoaded` is false until the first answer arrives, and stays true across
 * the background re-reads that follow (focus, sign-in, sign-out) so the app is
 * not torn down into a spinner every time the tab regains focus.
 *
 * While React hydrates server HTML it is false and the session null, whatever
 * the store holds: the server makes no auth call, so it always rendered "not
 * loaded", and Better Auth's store can answer before hydration runs.
 */
export function usePortalSession(): {
  isLoaded: boolean;
  session: PortalSession | null;
} {
  const hydrated = useHydrated();
  const { data: storeData, isPending } = portalAuth.useSession();
  const data = hydrated ? storeData : null;
  const session = data
    ? {
        userId: data.user.id,
        email: data.user.email,
        name: data.user.name,
        claimedTenantId:
          (data.session as { claimedTenantId?: string | null }).claimedTenantId ?? null,
      }
    : null;
  return { isLoaded: hydrated && (!isPending || data !== null), session };
}
