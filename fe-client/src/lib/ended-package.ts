/**
 * Why a package the member can no longer use has ended. A refund comes first:
 * it ends a package whatever its date and whatever was left on it.
 */
export function endedBecause(
  pkg: { refunded: boolean; expiresAt: string | null },
  now: number = Date.now(),
): "refunded" | "expired" | "used_up" {
  if (pkg.refunded) return "refunded";
  return pkg.expiresAt !== null && new Date(pkg.expiresAt).getTime() <= now ? "expired" : "used_up";
}
