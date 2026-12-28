/**
 * Thin fetch wrapper for the staff portal backend.
 *
 * Auth: a `getToken` callback is invoked on every request, and the token it
 * returns is sent as `Authorization: Bearer ...` — the portal session token
 * (`lib/portal-auth.ts`): the staff pool's on a studio's portal, the platform
 * pool's on the super portal.
 *
 * Errors: non-2xx responses throw an `ApiError` that carries `status` plus the
 * parsed JSON body (if any) so callers can render structured copy. A 401 on a
 * call that sent a token also ends the portal session (`lib/session-expiry.ts`)
 * and a maintenance answer shows the maintenance screen (`lib/maintenance.ts`).
 * On the super portal, a two-factor refusal shows its setup (`lib/two-factor-setup.ts`).
 *
 * Deadline and failure reporting: `lib/api-request.ts`. Pass `signal` to set
 * your own deadline in place of the default.
 */
import { DEFAULT_API_TIMEOUT_MS, UPLOAD_TIMEOUT_MS, sendApiRequest } from "@/lib/api-request";
import { getApiBaseUrl } from "@/lib/api-url";
import { noteMaintenance } from "@/lib/maintenance";
import { reportError } from "@/lib/report-error";
import { noteSessionExpiry } from "@/lib/session-expiry";
import { tenantRequestHeaders } from "@/lib/tenant-host";
import { noteTwoFactorSetup } from "@/lib/two-factor-setup";

export type TokenGetter = () => Promise<string | null>;

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `API error ${status}`);
    this.status = status;
    this.body = body;
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  signal?: AbortSignal;
}

function buildUrl(path: string, query?: RequestOptions["query"]) {
  const url = new URL(
    `${getApiBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`,
  );
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.append(k, String(v));
    }
  }
  return url.toString();
}

export async function apiFetch<T = unknown>(
  path: string,
  getToken: TokenGetter,
  opts: RequestOptions = {},
): Promise<T> {
  return apiStart<T>(path, await getToken(), opts)();
}

/**
 * Sends the request now and hands back the way to read its answer. What a
 * refusal sets off (the session ended, the maintenance screen, the `ApiError`)
 * waits for that read, so a request sent ahead of the page (`readAhead` in
 * `lib/portal-auth.ts`) does nothing on its own.
 */
export function apiStart<T = unknown>(
  path: string,
  token: string | null,
  opts: RequestOptions = {},
): () => Promise<T> {
  // The API hostname carries no tenancy — one backend serves every studio — so
  // every call names its own Tenant, read off the page's host.
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...tenantRequestHeaders(),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  // A FormData body goes as-is: the browser has to set the multipart boundary,
  // so declaring a Content-Type here would break the upload.
  const isFormData = opts.body instanceof FormData;
  if (opts.body !== undefined && !isFormData) headers["Content-Type"] = "application/json";

  const sent = sendApiRequest(
    buildUrl(path, opts.query),
    {
      method: opts.method ?? "GET",
      headers,
      body:
        opts.body === undefined
          ? undefined
          : isFormData
            ? (opts.body as FormData)
            : JSON.stringify(opts.body),
      signal: opts.signal,
      // This is an authenticated API client — auth/role responses must never be
      // served from the HTTP/bfcache. Always hit the network with the live token.
      cache: "no-store",
    },
    {
      report: reportError,
      label: "Portal API",
      timeoutMs: isFormData ? UPLOAD_TIMEOUT_MS : DEFAULT_API_TIMEOUT_MS,
    },
  );
  // Never read, its failure is nobody's; read, it is thrown below as ever.
  sent.catch(() => {});
  return async () => {
    const answer = await sent;
    if (!answer.ok) {
      // Only a call that actually sent `Authorization` says anything about the session.
      noteSessionExpiry(answer.status, Boolean(token), token || undefined);
      noteMaintenance(answer.status, answer.body);
      noteTwoFactorSetup(answer.status, answer.body);
      throw new ApiError(answer.status, answer.body);
    }
    return answer.body as T;
  };
}

/**
 * Convenience: bind a `getToken` once and get an `api.{get,post,patch,del}`
 * surface for the lifetime of a component.
 */
export function makeApi(getToken: TokenGetter) {
  return {
    get: <T>(path: string, query?: RequestOptions["query"]) =>
      apiFetch<T>(path, getToken, { method: "GET", query }),
    post: <T>(path: string, body?: unknown) =>
      apiFetch<T>(path, getToken, { method: "POST", body }),
    patch: <T>(path: string, body?: unknown) =>
      apiFetch<T>(path, getToken, { method: "PATCH", body }),
    put: <T>(path: string, body?: unknown) =>
      apiFetch<T>(path, getToken, { method: "PUT", body }),
    del: <T>(path: string) =>
      apiFetch<T>(path, getToken, { method: "DELETE" }),
  };
}

export type Api = ReturnType<typeof makeApi>;

/**
 * Open a short-lived signed URL the backend mints on demand (medical
 * Supporting Documents). The tab is opened synchronously so the click's user gesture
 * still counts — a `window.open` after an `await` is what popup blockers eat.
 */
export async function openSignedUrl(api: Api, path: string): Promise<void> {
  const tab = window.open("about:blank", "_blank");
  try {
    const { url } = await api.get<{ url: string }>(path);
    if (tab) tab.location.href = url;
    else window.location.href = url;
  } catch (err) {
    tab?.close();
    throw err;
  }
}
