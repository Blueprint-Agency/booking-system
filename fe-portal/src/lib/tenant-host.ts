/**
 * Which Tenant is a hostname for?
 *
 * One rule in every environment: `NEXT_PUBLIC_ROOT_DOMAIN` is everything after
 * the Tenant slug, and the slug is the hostname minus that suffix. Local,
 * staging and production differ only in the *value* of that variable, so a
 * Host-parsing bug cannot appear in production alone — which is the failure
 * mode this shape exists to rule out.
 *
 *   NEXT_PUBLIC_ROOT_DOMAIN        resolves
 *   portal.localhost:3001          acme.portal.localhost:3001
 *   portal.dev.reservetoday.app    acme.portal.dev.reservetoday.app
 *   portal.reservetoday.app        acme.portal.reservetoday.app
 *
 * The `portal.` label stays in the local root domain even though ports 3000 and
 * 3001 already separate the two apps: it makes fe-portal exercise the same
 * two-label strip locally that it runs in production.
 *
 * Pure on purpose. `proxy.ts` is a thin wrapper over this function and has no
 * test seam of its own; this is the seam `auth-redirect.test.ts` established.
 */

/** Everything after the Tenant slug. Local default; set per environment. */
export const ROOT_DOMAIN = process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? "portal.localhost:3001";

/**
 * Tenant context the proxy puts on the request. Every inbound header with this
 * prefix is deleted first — a caller must never be able to name its own Tenant.
 */
export const TENANT_HEADER_PREFIX = "x-tenant-";
export const TENANT_SLUG_HEADER = "x-tenant-slug";
export const TENANT_ID_HEADER = "x-tenant-id";
/** The path and query being opened, which a layout is not told otherwise. Set by the proxy on every request it passes on. */
export const ADDRESS_HEADER = "x-portal-address";

/**
 * A copy of `headers` with every `x-tenant-*` header removed — the first thing
 * the proxy does with a request, on every path through it. They are the app's
 * own trusted channel, so a caller must never be able to supply one and name
 * itself a Tenant (Vercel's explicit warning about proxy-set headers).
 */
export function withoutTenantHeaders(headers: Headers): Headers {
  const copy = new Headers(headers);
  for (const key of [...copy.keys()]) {
    if (key.startsWith(TENANT_HEADER_PREFIX)) copy.delete(key);
  }
  return copy;
}

/**
 * Labels that sit on the root domain but are not Tenants — something else
 * already answers there. A deliberate mirror of the backend's reserved-slug
 * list (`be/src/services/tenants/slug.ts`), which refuses these at Tenant
 * creation and remains the enforcement; because no Tenant can ever hold one,
 * treating them as "no Tenant" here cannot shadow a real studio.
 *
 * `admin` is the one that matters here: `admin.portal.…` is the super portal,
 * which is cross-tenant by definition and must not resolve to a studio.
 */
const NON_TENANT_LABELS = new Set([
  "admin",
  "api",
  "portal",
  "www",
  "dev",
  "staging",
  "app",
  "mail",
  "clerk",
  "assets",
]);

/**
 * The label the super portal answers on: `admin.portal.<root domain>`.
 *
 * It is in `NON_TENANT_LABELS` above and reserved at Tenant creation in the
 * backend, so no studio can ever hold it — which is what makes "this hostname is
 * the super portal" a decidable question rather than a guess.
 */
export const SUPER_PORTAL_LABEL = "admin";

/** One DNS label, lowercase: what a Tenant slug is allowed to be. */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Lowercase, drop the port, drop the root dot. The port goes from *both* sides
 * of the comparison, so `portal.localhost:3001` and `portal.localhost:3005` are
 * the same root domain — a dev server on another port must not stop resolving
 * Tenants.
 */
function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  // An IPv6 literal is bracketed; the colons inside it are not port separators.
  const closingBracket = h.startsWith("[") ? h.indexOf("]") : -1;
  const colon = h.lastIndexOf(":");
  if (colon > closingBracket && /^\d+$/.test(h.slice(colon + 1))) h = h.slice(0, colon);
  return h.replace(/\.$/, "");
}

/**
 * Could `label` be a Tenant's slug? A well-formed slug that no reserved label
 * has already taken.
 *
 * The question `tenantSlugFromHost` asks of a hostname's leading label, minus
 * the hostname. Exported for the Faro URL redaction
 * (`telemetry-redaction.ts`), which has to decide the same thing about a label
 * inside an arbitrary URL string rather than about this app's own host.
 */
export function isTenantLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase();
  if (NON_TENANT_LABELS.has(normalized)) return false;
  return SLUG.test(normalized);
}

/**
 * The Tenant slug in `host`, or null when the hostname names no Tenant — the
 * bare root domain, `www`, the super portal at `admin`, a host outside the root
 * domain (a Vercel preview URL), or a label that isn't a well-formed slug.
 *
 * Null is not an error, and on the super portal it is the correct answer — that
 * product is cross-tenant and its routes are exempt from tenant resolution
 * altogether. Everywhere else it is a dead end: the backend refuses a
 * tenant-scoped request carrying no `X-Tenant-Slug` with `tenant_required`
 * (400). Whether a well-formed slug
 * corresponds to a Tenant that *exists* is not decidable here — that is the
 * resolver's job, over HTTP.
 *
 * Locally this is why a studio's portal is reached at
 * `{slug}.portal.localhost:3001` rather than `localhost:3001`: the bare
 * host names no Tenant, exactly as the bare production domain does not.
 */
/**
 * The single label `host` adds to the root domain, or null when it adds none —
 * the bare root domain, or a host outside it entirely (a Vercel preview URL).
 *
 * Shared by the two questions asked of a hostname here — "which Tenant?" and
 * "is this the super portal?" — so they cannot disagree about what the label is.
 */
function rootDomainLabel(
  host: string | null | undefined,
  rootDomain: string,
): string | null {
  if (!host || !rootDomain) return null;

  const normalizedHost = normalizeHost(host);
  const root = normalizeHost(rootDomain);
  if (!root || normalizedHost === root) return null;
  if (!normalizedHost.endsWith(`.${root}`)) return null;

  return normalizedHost.slice(0, -(root.length + 1));
}

export function tenantSlugFromHost(
  host: string | null | undefined,
  rootDomain: string = ROOT_DOMAIN,
): string | null {
  const label = rootDomainLabel(host, rootDomain);
  if (label === null) return null;
  if (NON_TENANT_LABELS.has(label)) return null;
  return SLUG.test(label) ? label : null;
}

/**
 * Is this request for the super portal — the cross-tenant section where the dev
 * team creates and manages studios?
 *
 * The hostname is the whole of the answer on the client side: `admin` is a
 * reserved slug, so nothing else can ever be served here. It is emphatically
 * *not* the authorisation — that is `requirePlatformAdmin` on the backend, which
 * checks the signed-in account against the platform allowlist and refuses with a
 * 404. This only decides which UI a hostname gets, so that a studio's staff
 * never see a super portal they could not use anyway.
 */
export function isSuperPortalHost(
  host: string | null | undefined,
  rootDomain: string = ROOT_DOMAIN,
): boolean {
  return rootDomainLabel(host, rootDomain) === SUPER_PORTAL_LABEL;
}

/**
 * Where a request to a renamed studio's old address should go: the same path
 * and query, on the host that carries the studio's new slug instead.
 *
 * Only the leading label — the old slug, which `tenantSlugFromHost` read off
 * this same host — changes, so the port and the root domain, whatever this
 * environment's are, come along untouched.
 */
export function renamedTenantUrl(
  url: { protocol: string; host: string; pathname: string; search: string },
  toSlug: string,
): string {
  const host = url.host.trim().toLowerCase();
  return `${url.protocol}//${toSlug}${host.slice(host.indexOf("."))}${url.pathname}${url.search}`;
}

/**
 * `X-Tenant-Slug` for a browser-side API call.
 *
 * The API hostname never contains the Tenant — one backend serves everyone at
 * `api.reservetoday.app` — so every call has to say which Tenant it is for. The
 * page's own host is the answer, read through the same rule the proxy uses.
 */
export function tenantRequestHeaders(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const slug = tenantSlugFromHost(window.location.host);
  return slug ? { "X-Tenant-Slug": slug } : {};
}
