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

/** Some more or fewer, or a number to leave it at. */
export type BalanceMode = "add" | "set";

/** A private session package's sessions are only ever added to or taken from. */
export const balanceModes = (kind: string): BalanceMode[] => (kind === "pt" ? ["add"] : ["add", "set"]);

export type BalanceChange = { delta: number; after: number } | { balance: number; after: number };

/** Why a whole number typed can't be saved, in words, or null when nothing needs saying. `noun` is "credits" or "sessions". */
export function balanceProblem(mode: BalanceMode, typed: string, current: number, noun: string): string | null {
  const n = typed.trim() ? Number(typed) : 0;
  if (!Number.isInteger(n) || n >= 0) return null;
  if (mode === "set") return `${noun[0]!.toUpperCase()}${noun.slice(1)} can't be less than 0.`;
  if (current + n >= 0) return null;
  return current === 0 ? `There are no ${noun} left to take away.` : `You can take away ${current} at most.`;
}

/** What the form asks for, or null while it asks for nothing: no number, no change, or fewer than none left. */
export function balanceChange(mode: BalanceMode, typed: string, current: number): BalanceChange | null {
  if (mode === "set") {
    const balance = typedBalance(typed);
    return balance === null || balance === current ? null : { balance, after: balance };
  }
  const delta = typed.trim() ? Number(typed) : 0;
  if (!Number.isInteger(delta) || delta === 0 || current + delta < 0) return null;
  return { delta, after: current + delta };
}
