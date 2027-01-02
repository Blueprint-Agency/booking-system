/**
 * The response headers every page of the portal carries, applied from
 * `next.config.ts`. Kept here, as a pure function of the build's environment,
 * so the policy can be tested without a build. fe-client has its own copy — the
 * apps share no code.
 *
 * What the page loads, and so what the policy admits:
 *
 *  - scripts, styles, fonts: this origin only. `next/font` self-hosts the font.
 *  - fetches: the API (`NEXT_PUBLIC_API_URL`), and the Grafana Faro collector
 *    (`NEXT_PUBLIC_FARO_COLLECTOR_URL`) when one is configured. Uploads go
 *    through the API, not straight to R2.
 *  - images: any https host. A studio's logo, a merch photo or an avatar is a
 *    URL the studio owns — the CDN, an R2 public bucket, its own marketing site —
 *    so no fixed list is exact.
 *  - Stripe: nothing. The portal never loads Stripe.js and frames nothing.
 *
 * Two policies go out, alike but for inline scripts. The enforced one, from
 * `next.config.ts`, allows them. The stricter one allows only those carrying the
 * request's nonce, is made per request in `proxy.ts` (`requestPolicy`), and is
 * reported, not enforced. `docs/md/deployment.md` § Security headers.
 *
 * The camera is this origin's only: the check-in desk scans members' QR
 * codes with it. Nothing framed or third-party may ask for it.
 */

export type SecurityHeaderInput = {
  apiUrl: string | undefined;
  /** The Faro collector, when telemetry is on (`lib/telemetry.ts`). */
  faroUrl?: string;
  dev: boolean;
  /** When given, an inline script runs only if it carries this. */
  nonce?: string;
};

const LOCAL_API = "http://localhost:4000";

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function contentSecurityPolicy({ apiUrl, faroUrl, dev, nonce }: SecurityHeaderInput): string {
  const faroOrigin = originOf(faroUrl);
  const connect = ["'self'", originOf(apiUrl) ?? LOCAL_API, ...(faroOrigin ? [faroOrigin] : [])];
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", nonce ? `'nonce-${nonce}'` : "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", "https:"],
    "font-src": ["'self'", "data:"],
    "connect-src": connect,
    "frame-src": ["'none'"],
    "frame-ancestors": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
  };
  // No `upgrade-insecure-requests`: `make start` serves this production build
  // over plain http on `*.localhost`, and HSTS already holds deployed hosts to https.
  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(" ")}`)
    .join("; ");
}

export const REPORT_ONLY_HEADER = "Content-Security-Policy-Report-Only";
/** The request's nonce, for the portal's own inline script. */
export const NONCE_HEADER = "x-nonce";

/**
 * Give a request its nonce, and return the policy naming it for the response.
 *
 * The policy goes on the request too, over anything the caller sent: that is
 * where Next reads the nonce it puts on its own scripts. The portal's one inline
 * script (`early-reads.ts`) is given it in `app/layout.tsx`. `'self'` stays
 * beside the nonce, without `'strict-dynamic'`: a page keeps the policy it was
 * opened with, so the chunks a later navigation loads are allowed by origin.
 */
export function requestPolicy(headers: Headers): string {
  const nonce = btoa(crypto.randomUUID());
  const policy = contentSecurityPolicy({
    apiUrl: process.env.NEXT_PUBLIC_API_URL,
    faroUrl: process.env.NEXT_PUBLIC_FARO_COLLECTOR_URL,
    dev: process.env.NODE_ENV !== "production",
    nonce,
  });
  headers.delete("content-security-policy");
  headers.set(REPORT_ONLY_HEADER, policy);
  headers.set(NONCE_HEADER, nonce);
  return policy;
}

export function securityHeaders(input: SecurityHeaderInput): { key: string; value: string }[] {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(input) },
    { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-Frame-Options", value: "DENY" },
    {
      key: "Permissions-Policy",
      value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    },
  ];
}
