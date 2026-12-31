/**
 * The phone on the member's own profile. One on file is the studio's to change;
 * a member with none (ClassPass and an import may give none) can add theirs once.
 */
import { isValidPhoneNumber } from "react-phone-number-input";

export const INVALID_PHONE = "Please enter a valid phone number.";

/** Can the member add a phone here? `stored` is null until the profile has loaded. */
export function canAddPhone(stored: string | null): boolean {
  return stored !== null && stored.trim() === "";
}

/**
 * What a save sends of the phone: nothing when one is on file or none was
 * typed, else the number typed, held to the check the sign-up form runs.
 */
export function phoneToSave(
  stored: string | null,
  typed: string | undefined,
): { ok: true; patch: { phone?: string } } | { ok: false } {
  if (!canAddPhone(stored) || !typed) return { ok: true, patch: {} };
  return isValidPhoneNumber(typed) ? { ok: true, patch: { phone: typed } } : { ok: false };
}
