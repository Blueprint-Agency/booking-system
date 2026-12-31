/**
 * Whether checkout offers the Cross-Location Add-On beside an Unlimited Plan:
 * the studio prices it, and has a location besides the home studio for it to
 * cover. Before a home studio is picked, any second location will do. The
 * server refuses the rest (`assertAnotherLocation` in
 * be/src/services/packages/purchase.ts).
 */
export function offersCrossLocation(
  locations: readonly { id: string }[] | null,
  homeLocationId: string | null,
  rateSgd: string,
): boolean {
  if (!locations || !(Number(rateSgd) > 0)) return false;
  return homeLocationId === null ? locations.length > 1 : locations.some((l) => l.id !== homeLocationId);
}
