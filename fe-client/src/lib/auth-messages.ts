import { MIN_PASSWORD_LENGTH } from "./password.ts";

/**
 * A refused member auth call, in words.
 *
 * Two shapes arrive here and are read the same way: Better Auth's own answers
 * (`{ code, message }`, from the sign-in and code requests) and the backend's
 * (`{ error }`, from registration and the member routes). The session hook's
 * `client_blocked` comes back as a Better Auth `message`.
 *
 * A body its validation refuses comes back as `{ success, error }` with the
 * validator's own object as `error`: only the email is worth naming there.
 *
 * Pure, so it is testable without a browser. A code it does not know gets the
 * backend's own sentence when the refusal carries one (`{ error, message }`,
 * such as a phone that is not a phone number), and otherwise the caller's
 * fallback rather than the raw string — a member should never read
 * `internal_error`.
 */
export type MemberAuthError =
  | { status?: number; code?: string; message?: string; error?: unknown }
  | null
  | undefined;

/** Did the backend's validation refuse the email? */
function refusedEmail(error: unknown): boolean {
  const issues = error && typeof error === "object" ? (error as { issues?: unknown }).issues : null;
  return Array.isArray(issues) && issues.some((i: { path?: unknown } | null) => Array.isArray(i?.path) && i.path[0] === "email");
}

export function memberAuthMessage(error: MemberAuthError, fallback: string): string {
  if (!error) return fallback;
  if (error.status === 429) return "Too many attempts. Wait a minute, then try again.";

  const code = typeof error.error === "string" ? error.error : null;
  const reason = refusedEmail(error.error) ? "invalid_email" : (code ?? error.code ?? error.message ?? "").toLowerCase();
  switch (reason) {
    case "invalid_email":
      return "Please enter a valid email.";
    case "client_blocked":
      return "This account can't sign in here. Please contact the studio.";
    case "invalid_otp":
      return "That code is incorrect. Check the email and try again.";
    case "otp_expired":
      return "That code has expired. Ask for a new one.";
    case "too_many_attempts":
      return "Too many wrong codes. Ask for a new code.";
    case "account_not_found":
      return "Account not found. Check the email, or create an account.";
    case "already_member":
      return "You already have an account here. Sign in instead.";
    case "tenant_mismatch":
      return "You're signed in at another studio, and each studio has its own sign-in. Sign out, then sign in here.";
    case "invalid_email_or_password":
      return "That email or password is incorrect.";
    case "invalid_password":
      return "Your current password is incorrect.";
    case "password_too_short":
      return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
    case "password_too_long":
      return "That password is too long.";
    case "impersonation_forbidden":
      return "A member's password can't be changed while acting as them.";
    case "invalid_token":
      return "This link has expired or was already used. Ask for a new link.";
    default:
      return code && error.message ? error.message : fallback;
  }
}
