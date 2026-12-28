import { ERROR_CODES } from "./error-codes.ts";

/**
 * What a refused call may tell the member: the sentence the server wrote for
 * it, or ours for a refusal that only says to slow down. Null when there is
 * nothing fit to show, and the caller words it. A server fault never speaks to
 * the member, and neither does a bare code.
 *
 * Reads the error by shape, with no `@/` imports, so `node --test` can load it.
 */
export function refusalSentence(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const { status, body } = err as { status?: unknown; body?: unknown };
  if (typeof status !== "number" || status < 400 || status >= 500) return null;
  const { error, message } = (body && typeof body === "object" ? body : {}) as { error?: unknown; message?: unknown };
  const sentence = typeof message === "string" ? message.trim() : "";
  if (sentence && !/^[a-z0-9_]+$/.test(sentence)) return sentence;
  return error === ERROR_CODES.rate_limited || error === ERROR_CODES.too_many_requests
    ? "Too many attempts. Wait a minute, then try again."
    : null;
}
