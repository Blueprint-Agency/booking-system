/**
 * Take the studio's name, and any credential, out of the URLs Faro is about to
 * send. The name comes first below; the credentials are `redactUrlCredentials`.
 *
 * On this app the hostname *is* the Tenant — `{slug}.portal.reservetoday.app` —
 * so every browser event Faro builds from `location` carries a real studio's
 * slug: `page_url`, the session and view metadata it attaches on its own, the
 * `url` on a captured fetch or XHR, a `referrer`, even the script names in a
 * stacktrace. Grafana Cloud is a third party, and the tenancy rule
 * (`CLAUDE.md`, and `docs/md/observability-runbook.md` for telemetry) says a
 * studio's name must not reach it. The backend already obeys: its lines carry a
 * `tenantId` uuid and nothing else.
 *
 * So the Tenant label is **replaced, not dropped**. The shape of the URL is what
 * makes an error report worth having — "this happens on the checkout page" —
 * and the studio is still on the event, correctly, as the `tenantId` attribute
 * that `telemetry.ts` sets. Replacing rather than dropping also keeps the
 * reserved labels — `NON_TENANT_LABELS` in `tenant-host.ts`, which no studio
 * can hold — apart from a Tenant's, which matters most here: `admin` is the
 * super portal, and a super-portal error has to stay recognisable as one.
 *
 * Wired in as Faro's `beforeSend` hook, which is the last thing to touch an
 * event before it leaves the browser — one seam instead of a rewrite at each of
 * the SDK's call sites, several of which are inside the SDK.
 *
 * This copy covers the member app's hostnames as well as its own — see
 * `tenantRootDomains` — because a member app URL turns up on a portal event as
 * a referrer or inside an error. fe-client has its own copy: the apps share no
 * code (`CLAUDE.md`), and the member app is on the same slug-shaped hostnames.
 */
import type { BeforeSendHook, TransportItem } from "@grafana/faro-web-sdk";
import { ROOT_DOMAIN, isTenantLabel } from "./tenant-host";

/**
 * What a Tenant's label becomes. `_` is not a legal DNS label character and the
 * backend's slug gate refuses anything that is not one
 * (`be/src/services/tenants/slug.ts`), so no studio can ever hold this name —
 * a redacted hostname can never be read back as a real one.
 */
export const TENANT_URL_PLACEHOLDER = "_tenant";

/** The label this app's root domain adds to the member app's, in every environment. */
const PORTAL_ROOT_LABEL = "portal";

/** Regex-escape a root domain before it goes into a pattern. */
function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The root domains a Tenant label can sit on, as seen from this app: this one's
 * own, and the member app's.
 *
 * Two, not one. This app's root domain is the member app's with a `portal.`
 * label in front of it, in every environment (`tenant-host.ts`), and a member
 * app URL reaches a portal event easily — a `referrer` from a cross-app link, a
 * URL quoted in an error. A pattern built only from `portal.…` would let
 * `{slug}.reservetoday.app` through unredacted, which is the whole bug.
 *
 * The `portal` label is what makes the second root safe to derive: strip any
 * other leading label and the remainder could be a public suffix, and a pattern
 * on `app` would rewrite hostnames belonging to nobody here. A single-label
 * remainder is refused for the same reason, with `localhost` the one exception —
 * locally the member app's root really is a bare `localhost`.
 */
function tenantRootDomains(rootDomain: string): string[] {
  const root = rootDomain.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!root.startsWith(`${PORTAL_ROOT_LABEL}.`)) return [root];
  const rest = root.slice(PORTAL_ROOT_LABEL.length + 1);
  return rest.includes(".") || rest === "localhost" ? [root, rest] : [root];
}

/**
 * Hostnames on one of those root domains, wherever they appear in a string — a
 * bare URL, a `next=` query parameter, a sentence in an error message.
 *
 * Three parts. The **boundary** makes the match start at a hostname rather than
 * in the middle of one, so `reservetoday.app` inside `my.reservetoday.appx`
 * is not a root domain; `%2f` is there because an encoded URL nested in a query
 * string has no literal slash in front of its host, and `_` counts as part of a
 * host so that an already-redacted `_tenant.…` is not redacted a second time.
 * The **labels** are everything the host adds to the root domain, leftmost
 * first — the leftmost is the Tenant candidate, and the ones after it come
 * along untouched. The trailing **lookahead** rules out a longer domain that
 * merely starts with ours.
 *
 * Deliberately no lookbehind: Safari only learned it in 16.4, and a `SyntaxError`
 * here would be thrown while building the hook that guards the tenancy rule.
 */
function hostPatterns(rootDomain: string): RegExp[] {
  return tenantRootDomains(rootDomain).map(
    (root) =>
      new RegExp(
        `(%2f|^|[^a-z0-9._-])((?:[a-z0-9-]+\\.)+)${escapeForRegExp(root)}(?![a-z0-9.-])`,
        "gi",
      ),
  );
}

/**
 * `value` with the Tenant label of every hostname on the root domain replaced by
 * the placeholder.
 *
 * Paths, queries and uuids are left exactly as they are: a Tenant's uuid may
 * appear in a path, and that is allowed — the rule is about names. A hostname
 * whose leading label is one `isTenantLabel` refuses is returned character for
 * character, so a super-portal error still reads as one.
 */
export function redactTenantUrls(value: string, rootDomain: string = ROOT_DOMAIN): string {
  return redactWith(value, hostPatterns(rootDomain));
}

function redactWith(value: string, patterns: RegExp[]): string {
  if (!value) return value;
  let out = value;
  for (const pattern of patterns) {
    out = out.replace(pattern, (match: string, boundary: string, labels: string) => {
      // The leftmost label is the Tenant candidate; the rest of the host is not.
      const first = labels.slice(0, labels.indexOf("."));
      if (!isTenantLabel(first)) return match;
      const host = match.slice(boundary.length).toLowerCase();
      return boundary + TENANT_URL_PLACEHOLDER + host.slice(first.length);
    });
  }
  return out;
}

/** What a credential's value becomes. */
export const CREDENTIAL_PLACEHOLDER = "_redacted";

/**
 * A query or fragment parameter that holds a credential, up to and including its
 * `=`. An invitation's token, a password reset's and a sign-in code are each
 * enough on their own to act as someone, and an email names them.
 *
 * By the end of the name, so `invite_token` and `accessToken` count as well as
 * `token`: a parameter added later is covered without a change here. The
 * delimiters match percent-encoded too, once or many times over, because a URL
 * nested in a `next=` has its own inside.
 */
const CREDENTIAL_PARAM =
  /(?:^|[?&#]|%(?:25)*(?:3f|26|23))[\w.-]{0,60}?(?:token|grant|code|otp|secret|password|signature|jwt|email)(=|%(?:25)*3d)/gi;

/** The API's reset link, whose token is the next path segment. */
const RESET_PATH = /(?:\/|%(?:25)*2f)reset-password(\/|%(?:25)*2f)/gi;

/**
 * Where a value that opened with `separator` ends: at the next delimiter
 * encoded no deeper than the separator itself. One encoded deeper is part of
 * the value.
 */
function valueEnd(text: string, from: number, separator: string, inPath: boolean): number {
  const depth = separator.startsWith("%") ? (separator.length - 1) / 2 : 0;
  const encoded = depth > 0 ? `|%(?:25){0,${depth - 1}}(?:26|23${inPath ? "|2f|3f" : ""})` : "";
  const end = new RegExp(`[\\s"'<>&#${inPath ? "/?" : ""}]${encoded}`, "gi");
  end.lastIndex = from;
  return end.exec(text)?.index ?? text.length;
}

/**
 * `value` with every credential in every URL in it replaced by the placeholder.
 * The parameter's name stays, so an event still says what the page was opened with.
 */
export function redactUrlCredentials(value: string): string {
  let out = value;
  for (const [pattern, inPath] of [[CREDENTIAL_PARAM, false], [RESET_PATH, true]] as const) {
    let kept = "";
    let at = 0;
    for (const match of out.matchAll(pattern)) {
      const start = match.index + match[0].length;
      // Inside a value already taken out.
      if (start < at) continue;
      const end = valueEnd(out, start, match[1]!, inPath);
      if (end === start) continue;
      kept += out.slice(at, start) + CREDENTIAL_PLACEHOLDER;
      at = end;
    }
    out = kept + out.slice(at);
  }
  return out;
}

/** A plain object or array — the only shapes a Faro transport item is built from. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * A copy of `value` with every string in it redacted.
 *
 * A copy, not an edit in place: the `meta` on a transport item is the SDK's own
 * live metadata object, and writing a placeholder into it would leave Faro
 * believing the browser is on a page it has never been on.
 *
 * Class instances are returned as they are rather than rebuilt — Faro can hang
 * the original `Error` off an item, and a redacted `Error` would lose its
 * prototype and its stack. Its parsed stacktrace, which is what actually ships,
 * is plain objects and is redacted.
 */
export function redactTenantUrlsDeep<T>(value: T, rootDomain: string = ROOT_DOMAIN): T {
  return walk(value, hostPatterns(rootDomain), new WeakMap()) as T;
}

function walk(value: unknown, patterns: RegExp[], seen: WeakMap<object, unknown>): unknown {
  if (typeof value === "string") return redactUrlCredentials(redactWith(value, patterns));
  if (Array.isArray(value)) {
    const existing = seen.get(value);
    if (existing) return existing;
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(walk(entry, patterns, seen));
    return copy;
  }
  if (isPlainObject(value)) {
    const existing = seen.get(value);
    if (existing) return existing;
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [key, entry] of Object.entries(value)) copy[key] = walk(entry, patterns, seen);
    return copy;
  }
  return value;
}

/**
 * Faro's `beforeSend` hook: redact the item, then let it go.
 *
 * Returning null drops the event, and this does so in exactly one case — a
 * redaction that threw. Letting the item through instead would send the URLs
 * unredacted, which is the bug this file exists to close; a lost event is the
 * cheaper failure. `rootDomain` is the test seam, as in `tenant-host.ts`.
 */
export function tenantUrlRedactor(rootDomain: string = ROOT_DOMAIN): BeforeSendHook {
  const patterns = hostPatterns(rootDomain);
  return (item: TransportItem) => {
    try {
      return walk(item, patterns, new WeakMap()) as TransportItem;
    } catch {
      return null;
    }
  };
}
