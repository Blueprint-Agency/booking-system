import { ApiError } from "@/lib/api";
import { SLUG_REASONS } from "@/lib/platform";
import { zoneRefusalMessage } from "@/lib/studio-time-zones";

/** Why a studio could not be created, for either form that makes one. The backend is atomic: nothing was left behind. */
export function createStudioProblem(err: unknown, timezone: string, zoneTyped: boolean): string {
  const body =
    err instanceof ApiError && err.body && typeof err.body === "object"
      ? (err.body as { error?: string; message?: string })
      : {};
  const code = body.error;
  if (code && SLUG_REASONS[code]) return SLUG_REASONS[code];
  if (code === "admin_email_invalid") return "That admin email doesn’t look like an address.";
  return (
    zoneRefusalMessage(code, timezone, zoneTyped) ??
    (code === "invalid_request" && body.message
      ? body.message
      : "Could not create the studio. Nothing was left half-created — try again.")
  );
}

/**
 * Whether the New studio form may be submitted. Kept apart from the dialog so
 * the rule can be tried without rendering it.
 *
 * Every field the studio cannot be created without must be present: a name, an
 * available address, and a time zone, which is fixed once the studio exists and
 * so is never left to a default.
 */
export function canCreateStudio(form: {
  submitting: boolean;
  name: string;
  slug: string;
  slugAvailable: boolean;
  prefixError: string | null | undefined;
  timezone: string;
}): boolean {
  return (
    !form.submitting &&
    Boolean(form.name.trim()) &&
    Boolean(form.slug) &&
    Boolean(form.timezone.trim()) &&
    form.slugAvailable &&
    !form.prefixError
  );
}
