/**
 * Browser telemetry: Grafana Faro, started once from `instrumentation-client.ts`.
 *
 * **Off unless `NEXT_PUBLIC_FARO_COLLECTOR_URL` is set.** Local, CI and preview
 * builds leave it unset, and then every function here does nothing and nothing
 * leaves the browser. The URL is also admitted by the CSP
 * (`lib/security-headers.ts`).
 *
 * Faro captures uncaught errors and Web Vitals on its own; `reportError` pushes
 * the errors the app catches itself. The console is not captured — the sink
 * already logs there, and capturing it would send every error twice.
 *
 * **The SDK loads after the page.** It is a large script no member is waiting
 * for, so it is fetched (`telemetry-faro.ts`) once the page has loaded and gone
 * quiet. Until then uncaught errors, caught ones and the user are kept here in
 * order and handed over when it starts, and an error brings the start forward
 * to that moment. Web Vitals are read from the browser's own buffer, so the
 * ones from before the start are still reported.
 *
 * **Who, but not who by name.** The user is the auth user id and nothing else —
 * never an email or a name — plus the Tenant id as an attribute, so an event can
 * be traced to a studio and an account without the telemetry holding personal
 * data. `components/telemetry-user.tsx` keeps it in step with the session.
 *
 * **And not which studio by name.** This app's hostname *is* the Tenant, so
 * every URL Faro derives from `location` would carry a studio's slug to a third
 * party. The `beforeSend` hook (`telemetry-faro.ts`) rewrites the Tenant label
 * out of every URL on an event before it leaves the browser — see
 * `telemetry-redaction.ts`.
 */
import type { Faro } from "@grafana/faro-web-sdk";

const COLLECTOR_URL = process.env.NEXT_PUBLIC_FARO_COLLECTOR_URL;

/** How long after the page's `load` event the SDK is fetched, and then the longest wait for a quiet moment. */
const START_AFTER_MS = 5_000;
const IDLE_WAIT_MS = 5_000;
/** What is kept while the SDK is on its way: a page failing in a loop keeps the first of them. */
const MAX_HELD = 50;

let started = false;
let faro: Faro | null = null;
let loading = false;
let held: ((faro: Faro) => void)[] = [];

/** The latest change of user that `held` had no room for: whose errors come next must never be lost. */
let heldUser: ((faro: Faro) => void) | null = null;

/** Now, or as soon as the SDK is up. False when there was no room to keep it. */
function withFaro(send: (faro: Faro) => void): boolean {
  if (faro) send(faro);
  else if (held.length < MAX_HELD) held.push(send);
  else return false;
  return true;
}

/** A change of user keeps its place among the errors, and is kept even when they have filled the queue. */
function withFaroUser(send: (faro: Faro) => void): void {
  if (!withFaro(send)) heldUser = send;
}

function onEarlyError(event: ErrorEvent): void {
  // Faro's own handler, which it installs as `window.onerror` when it starts.
  withFaro(() => window.onerror?.(event.message, event.filename, event.lineno, event.colno, event.error));
  void loadFaro();
}

function onEarlyRejection({ reason }: PromiseRejectionEvent): void {
  // Worded as Faro words them, so an early rejection groups with a later one.
  withFaro(({ api }) => {
    if (reason instanceof Error) {
      api.pushError(reason);
    } else if (reason && typeof reason === "object") {
      api.pushError(new Error(`Non-Error exception captured with keys: ${Object.keys(reason)}`));
    } else {
      api.pushError(new Error(`Non-Error promise rejection captured with value: ${String(reason)}`), {
        type: "UnhandledRejection",
        stackFrames: [],
      });
    }
  });
  void loadFaro();
}

async function loadFaro(): Promise<void> {
  if (faro || loading || !COLLECTOR_URL) return;
  loading = true;
  try {
    const { initFaro } = await import("./telemetry-faro.ts");
    const sdk = initFaro(COLLECTOR_URL);
    window.removeEventListener("error", onEarlyError);
    window.removeEventListener("unhandledrejection", onEarlyRejection);
    faro = sdk;
    const waiting = held;
    held = [];
    for (const send of waiting) send(sdk);
    heldUser?.(sdk);
    heldUser = null;
  } catch (err) {
    // Telemetry that cannot start must not take the app down with it.
    console.error("[telemetry] Faro failed to start", err);
  } finally {
    // An SDK that did not arrive is asked for again at the next error.
    loading = false;
  }
}

export function startTelemetry(): void {
  if (started || !COLLECTOR_URL || typeof window === "undefined") return;
  started = true;
  window.addEventListener("error", onEarlyError);
  window.addEventListener("unhandledrejection", onEarlyRejection);
  const whenQuiet = () =>
    setTimeout(() => {
      // Safari has no `requestIdleCallback`.
      if ("requestIdleCallback" in window) requestIdleCallback(() => void loadFaro(), { timeout: IDLE_WAIT_MS });
      else void loadFaro();
    }, START_AFTER_MS);
  if (document.readyState === "complete") whenQuiet();
  else window.addEventListener("load", whenQuiet, { once: true });
}

/** Send a caught error. Context values are stringified; undefined ones are dropped. */
export function pushTelemetryError(error: unknown, context?: Record<string, unknown>): void {
  if (!started) return;
  const strings: Record<string, string> = {};
  for (const [key, value] of Object.entries(context ?? {})) {
    if (value !== undefined) strings[key] = String(value);
  }
  const sent = error instanceof Error ? error : new Error(String(error));
  const timestampOverwriteMs = Date.now();
  withFaro(({ api }) => api.pushError(sent, { context: strings, timestampOverwriteMs }));
  void loadFaro();
}

/** Tag what follows with the signed-in auth user, and their studio when the session names one. */
export function setTelemetryUser(userId: string, tenantId: string | null): void {
  if (!started) return;
  withFaroUser(({ api }) => api.setUser({ id: userId, ...(tenantId ? { attributes: { tenantId } } : {}) }));
}

export function clearTelemetryUser(): void {
  if (!started) return;
  withFaroUser(({ api }) => api.resetUser());
}
