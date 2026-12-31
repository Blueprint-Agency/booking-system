/** The most a package may hold after a staff edit, as the backend refuses past it. */
export const MAX_PACKAGE_BALANCE = 10_000;

/**
 * The balance typed into the New balance box, or null while it is not one: an
 * emptied box is not a balance of 0, which would take every credit away.
 */
export function typedBalance(typed: string): number | null {
  if (!typed.trim()) return null;
  const n = Number(typed);
  return Number.isInteger(n) && n >= 0 ? n : null;
}
