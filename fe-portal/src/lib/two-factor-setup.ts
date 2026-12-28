/**
 * The super portal's refusal of a session that has not proved an authenticator
 * app (`403 two_factor_setup_required`, be-portal.md § Super portal two-factor),
 * and which step it says comes next. Any call can be the one that hears it, so
 * `lib/api.ts` notes each answer here and the super portal's shell shows the
 * step in place of the page (`components/platform/two-factor-setup.tsx`).
 *
 * A backend that does not ask for two-factor never sends it, and the portal is
 * then as it always was. Relative imports only, so `node --test` can load it.
 */
import { refusalCode } from "./access-refusal";
import { ERROR_CODES } from "./error-codes";

/** `sign_in`: this session cannot set anything up; signing in again can. */
export type SetupStep = "confirm_email" | "set_up" | "sign_in";

/** The step an answer asks for, or null when it is not this refusal. */
export function setupStepIn(status: number, body: unknown): SetupStep | null {
  if (status !== 403 || refusalCode(body) !== ERROR_CODES.two_factor_setup_required) return null;
  const { next } = body as { next?: unknown };
  return next === "confirm_email" || next === "set_up" ? next : "sign_in";
}

let step: SetupStep | null = null;
const listeners = new Set<() => void>();

export const currentSetupStep = (): SetupStep | null => step;

/** Move to a step, or to null once there is nothing left to do. */
export function goToSetupStep(next: SetupStep | null): void {
  if (next === step) return;
  step = next;
  listeners.forEach(listener => listener());
}

export function onSetupStep(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tell the portal if the backend answered with a step. Returns whether it did. */
export function noteTwoFactorSetup(status: number, body: unknown): boolean {
  const next = setupStepIn(status, body);
  if (next) goToSetupStep(next);
  return next !== null;
}

/** A refused two-factor call, in words. */
export function twoFactorError(status: number, body: unknown): string {
  if (status === 429) {
    const seconds = Number((body as { retry_after?: unknown } | null)?.retry_after);
    const minutes = seconds > 60 ? Math.ceil(seconds / 60) : 0;
    return `Too many attempts. Wait ${minutes ? `${minutes} minutes` : "a minute"}, then try again.`;
  }
  switch (refusalCode(body)) {
    case ERROR_CODES.invalid_otp:
      return "That code isn’t right. Check it and try again.";
    case ERROR_CODES.otp_expired:
      return "That code has expired. Ask for a new one.";
    default:
      return "Something went wrong. Please try again.";
  }
}

/** A key in groups of four, to read and type by hand. */
export const groupedKey = (key: string): string => key.replace(/.{4}(?=.)/g, "$& ");
