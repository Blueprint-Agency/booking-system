/**
 * A refused email step, in words: what the sign-in form says when the backend
 * will not name a next screen for an address.
 */
import { refusalCode } from "./access-refusal";
import { ERROR_CODES } from "./error-codes";

export function signInStepError(status: number, body: unknown, email: string): string {
  const code = refusalCode(body);
  if (code === ERROR_CODES.account_not_found) {
    return `${email} is not registered as staff at this studio. Check the email, or ask a studio admin to invite you.`;
  }
  // `password_link_refused`: the auth pool's own per-address budget for links, spent.
  if (status === 429 || code === ERROR_CODES.password_link_refused) {
    return "Too many attempts. Wait a minute, then try again.";
  }
  if (status === 400) return "Enter a valid email address.";
  return "We couldn't continue. Please try again.";
}
