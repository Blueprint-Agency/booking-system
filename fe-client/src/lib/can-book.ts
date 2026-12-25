/**
 * Whether the member holds something that can pay for a class, from the two
 * reads the app keeps: the class entitlements the schedule caches, and the
 * member's packages, which every cancel and purchase reads again before it
 * hands back. The cached one can predate a cancel that just returned the last
 * credit, so either saying yes is a yes: "You need a package" is only for a
 * member neither read finds one for. A yes that turns out wrong opens the Book
 * sheet, which reads the packages afresh.
 */
export function holdsClassPackage(
  entitlements: { has_active_unlimited: boolean; has_active_bundle_credits: boolean } | null,
  wallet: { isUnlimited: boolean; classCredits: number },
): boolean {
  return (
    !!entitlements?.has_active_unlimited ||
    !!entitlements?.has_active_bundle_credits ||
    wallet.isUnlimited ||
    wallet.classCredits > 0
  );
}
