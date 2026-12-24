/**
 * Which Tenant is a hostname for?
 *
 * One rule in every environment: `NEXT_PUBLIC_ROOT_DOMAIN` is everything after
 * the Tenant slug, and the slug is the hostname minus that suffix. Local,
 * staging and production differ only in the *value* of that variable, so a
 * Host-parsing bug cannot appear in production alone — which is the failure
 * mode this shape exists to rule out.
 *
 *   NEXT_PUBLIC_ROOT_DOMAIN     resolves
 *   localhost:3000              acme.localhost:3000
 *   dev.reservetoday.app        acme.dev.reservetoday.app
 *   reservetoday.app            acme.reservetoday.app
 *
 * Pure on purpose. `proxy.ts` is a thin wrapper over this function and has no
 * test seam of its own; this is the seam `auth-redirect.test.ts` established.
 */

/** Everything after the Tenant slug. Local default; set per environment. */
export const ROOT_DOMAIN = process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? "localhost:3000";

/**
 * Tenant context the proxy puts on the request. Every inbound header with this
 * prefix is deleted first — a caller must never be able to name its own Tenant.
 */
export const TENANT_HEADER_PREFIX = "x-tenant-";
export const TENANT_SLUG_HEADER = "x-tenant-slug";
export const TENANT_ID_HEADER = "x-tenant-id";

/**
 * Labels that sit on the root domain but are not Tenants — something else
 * already answers there. A deliberate mirror of the backend's reserved-slug
 * list (`be/src/services/tenants/slug.ts`), which refuses these at Tenant
 * creation and remains the enforcement; because no Tenant can ever hold one,
 * treating them as "no Tenant" here cannot shadow a real studio.
 *
 * `portal` is the one that bites: on the production client root
 * `reservetoday.app`, `portal.reservetoday.app` is fe-portal's own hostname and
 * must not be read as a studio called "portal".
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

/** One DNS label, lowercase: what a Tenant slug is allowed to be. */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Lowercase, drop the port, drop the root dot. The port goes from *both* sides
 * of the comparison, so `localhost:3000` and `localhost:3005` are the same root
 * domain — a dev server on another port must not stop resolving Tenants.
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
 * bare root domain, `www`, the super portal, a host outside the root domain
 * (a Vercel preview URL), or a label that isn't a well-formed slug.
 *
 * Null is not an error, but it is a dead end for anything that needs data: the
 * backend refuses a tenant-scoped request carrying no `X-Tenant-Slug` with
 * `tenant_required` (400). It never answers as a default Tenant, which would
 * silently render one studio's data on the bare root domain. Whether a
 * well-formed slug corresponds to a Tenant that *exists* is not decidable here —
 * that is the resolver's job, over HTTP.
 *
 * Locally this is why the dev server is reached at
 * `{slug}.localhost:3000` rather than `localhost:3000`: the bare host names
 * no Tenant, exactly as the bare production domain does not.
 */
export function tenantSlugFromHost(
  host: string | null | undefined,
  rootDomain: string = ROOT_DOMAIN,
): string | null {
  if (!host || !rootDomain) return null;

  const normalizedHost = normalizeHost(host);
  const root = normalizeHost(rootDomain);
  if (!root || normalizedHost === root) return null;
  if (!normalizedHost.endsWith(`.${root}`)) return null;

  const label = normalizedHost.slice(0, -(root.length + 1));
  if (NON_TENANT_LABELS.has(label)) return null;
  return SLUG.test(label) ? label : null;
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

/** The route that renders the platform's own product page. */
export const PLATFORM_SITE_PATH = "/platform-site";

/**
 * Is `host` the platform's own address: the bare root domain, or `www` on it?
 *
 * Narrower than "names no Tenant". `portal`, `api` and a Vercel preview URL name
 * none either, and are not where the product page lives.
 */
export function isPlatformHost(
  host: string | null | undefined,
  rootDomain: string = ROOT_DOMAIN,
): boolean {
  if (!host || !rootDomain) return false;
  const normalizedHost = normalizeHost(host);
  const root = normalizeHost(rootDomain);
  return root !== "" && (normalizedHost === root || normalizedHost === `www.${root}`);
}

/**
 * What the platform's own address does with a path: `/` is the product page
 * (`"site"`), and any other page goes to `/` (`"home"`), because without a
 * studio it has nothing to show. A file such as `/robots.txt` is left alone.
 * Null on every other host.
 */
export function platformSiteRoute(
  host: string | null | undefined,
  pathname: string,
  rootDomain: string = ROOT_DOMAIN,
): "site" | "home" | null {
  if (!isPlatformHost(host, rootDomain)) return null;
  if (pathname === "/") return "site";
  if (/\.[^/]+$/.test(pathname)) return null;
  return "home";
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
