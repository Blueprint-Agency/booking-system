/**
 * Browser telemetry: Grafana Faro, started once from `instrumentation-client.ts`.
 * fe-client has its own copy — the apps share no code.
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
 * **The SDK arrives after the page.** It is a large script, and starting it
 * before the page held every page up, so it is fetched once the page has loaded
 * and settled (`telemetry-faro.ts`). Nothing before then is lost: uncaught
 * errors and what `reportError` pushes are held (`telemetry-hold.ts`) and handed
 * over when it starts, an error fetches it at once, and the browser keeps the timings Web
 * Vitals are read from.
 *
 * **Who, but not who by name.** The user is the auth user id and nothing else —
 * never an email or a name — plus the Tenant id as an attribute (absent on the
 * super portal, whose sessions carry none), so an event can be traced to a
 * studio and an account without the telemetry holding personal data.
 * `components/telemetry-user.tsx` keeps it in step with the session.
 *
 * **And not which studio by name.** This app's hostname *is* the Tenant, so
 * every URL Faro derives from `location` would carry a studio's slug to a third
 * party. The `beforeSend` hook in `telemetry-faro.ts` rewrites the Tenant label
 * out of every URL on an event before it leaves the browser — see
 * `telemetry-redaction.ts`.
 */
import type { Faro } from "@grafana/faro-web-sdk";
import { telemetryHold } from "./telemetry-hold";

const COLLECTOR_URL = process.env.NEXT_PUBLIC_FARO_COLLECTOR_URL;

/** How long after its scripts have loaded the SDK is fetched: past the page's own first reads, on a slow phone too. */
const FETCH_AFTER_LOAD_MS = 5_000;
/** Errors held while the SDK is on its way. A page failing in a loop must not grow this for ever. */
const MOST_HELD = 50;

let started = false;

const hold = telemetryHold<Faro, { userId: string; tenantId: string | null }>({
  start: async () => {
    if (!COLLECTOR_URL) throw new Error("No collector is configured");
    const { startFaro } = await import("./telemetry-faro");
    return startFaro(COLLECTOR_URL);
  },
  onStarted: () => {
    // Faro's own handlers have taken over. Not before: a start that throws must
    // leave these hearing the errors that follow.
    window.removeEventListener("error", holdError);
    window.removeEventListener("unhandledrejection", holdRejection);
  },
  // Telemetry that cannot start must not take the portal down with it.
  onFailed: (err) => console.error("[telemetry] Faro failed to start", err),
  tag: ({ api }, user) => {
    if (!user) return api.resetUser();
    api.setUser({ id: user.userId, ...(user.tenantId ? { attributes: { tenantId: user.tenantId } } : {}) });
  },
  most: MOST_HELD,
});

export function startTelemetry(): void {
  if (started || !COLLECTOR_URL || typeof window === "undefined") return;
  started = true;
  window.addEventListener("error", holdError);
  window.addEventListener("unhandledrejection", holdRejection);
  const later = () => setTimeout(whenIdle, FETCH_AFTER_LOAD_MS);
  if (document.readyState === "complete") later();
  else window.addEventListener("load", later, { once: true });
}

function whenIdle(): void {
  // Safari has no `requestIdleCallback`.
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(hold.fetch, { timeout: 2_000 });
  else hold.fetch();
}

function holdError(event: ErrorEvent): void {
  // A failed image or script fires `error` at its own element, not at the window.
  if (event.target !== window) return;
  // Through the handler Faro has put on the window by then, so an early error is
  // described exactly as a later one is.
  hold.send(() => {
    window.onerror?.(event.message, event.filename, event.lineno, event.colno, event.error as Error | undefined);
  });
}

function holdRejection(event: PromiseRejectionEvent): void {
  const reason: unknown = event.reason;
  const timestampOverwriteMs = Date.now();
  hold.send((sdk) => {
    if (reason instanceof Error) sdk.api.pushError(reason, { timestampOverwriteMs });
    else {
      sdk.api.pushError(new Error(`Non-Error promise rejection captured with value: ${String(reason)}`), {
        type: "UnhandledRejection",
        stackFrames: [],
        timestampOverwriteMs,
      });
    }
  });
}

/** Send a caught error. Context values are stringified; undefined ones are dropped. */
export function pushTelemetryError(error: unknown, context?: Record<string, unknown>): void {
  if (!started) return;
  const strings: Record<string, string> = {};
  for (const [key, value] of Object.entries(context ?? {})) {
    if (value !== undefined) strings[key] = String(value);
  }
  const pushed = error instanceof Error ? error : new Error(String(error));
  const timestampOverwriteMs = Date.now();
  hold.send((sdk) => sdk.api.pushError(pushed, { context: strings, timestampOverwriteMs }));
}

/** Tag what follows with the signed-in auth user, and their studio when the session names one. */
export function setTelemetryUser(userId: string, tenantId: string | null): void {
  hold.setUser({ userId, tenantId });
}

export function clearTelemetryUser(): void {
  hold.setUser(null);
}
