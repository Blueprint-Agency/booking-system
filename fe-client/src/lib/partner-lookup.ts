import { ERROR_CODES } from "./error-codes.ts";

/** Is the email a lookup was asked for still the one in the box? An answer about any other is dropped. */
export const lookupStillWanted = (asked: string, typed: string): boolean => asked === typed.trim();

/** A 2-on-1 request refused because of who the partner is, in words; null for any other refusal. */
export function partnerRefusal(code: string | null): string | null {
  switch (code) {
    case ERROR_CODES.partner_cannot_be_requester:
      return "You can't be your own partner. Enter the other person's email.";
    case ERROR_CODES.partner_not_active:
      return "Your partner's account isn't active at this studio. Pick another partner, or contact the studio.";
    default:
      return null;
  }
}

/**
 * What a partner lookup that threw means for the private session form.
 *
 * The backend refuses a badly formed email with a `400` (`GET
 * /me/pt-sessions/partner-lookup` validates it). That is an answer about the
 * email, one for the member to correct: retrying it cannot help. Anything else
 * (a `5xx`, a dropped connection) is the lookup itself failing, and the studio
 * has not said whether the address is a member, so the member may try again.
 *
 * No `@/` imports, so `node --test` can load it.
 */
export type PartnerLookupFailure = "invalid_email" | "failed";

export function partnerLookupFailure(err: unknown): PartnerLookupFailure {
  const status =
    err && typeof err === "object" && "status" in err ? (err as { status: unknown }).status : null;
  return status === 400 ? "invalid_email" : "failed";
}
