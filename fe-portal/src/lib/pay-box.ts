/**
 * One inline pay amount on Finance: what its box holds, and what leaving it,
 * Enter, Escape and the server's answer each do to it. One of these per row, so
 * saving one never touches what is being typed in another.
 *
 * Pure, so every rule is checked without a browser. The box is a text field, not
 * a number one: a number field reads "8-0" back as an empty string, which is
 * indistinguishable from cleared, and clearing a pay is a real edit.
 */

/** The most the money columns hold; the backend refuses more (`MAX_PAY_SGD`). */
const MOST_SGD = 99_999_999.99;

const AMOUNT = /^-?(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/;

export type ParsedAmount = { ok: true; amount: number | null } | { ok: false; problem: string };

/**
 * Typed text as an amount: "80", "80.50", "1,200", with or without "S$". Empty
 * is null, no amount. Anything else is a problem and never a number, so a slip
 * of the hand cannot be saved as one. Only a deduction goes below zero.
 */
export function parseAmount(text: string, { negative = false }: { negative?: boolean } = {}): ParsedAmount {
  const t = text.trim();
  if (t === "") return { ok: true, amount: null };
  const digits = t.replace(/^(-?)S?\$\s*/i, "$1");
  if (!AMOUNT.test(digits)) return { ok: false, problem: "Enter an amount like 80 or 80.50" };
  const amount = Number(digits.replaceAll(",", ""));
  if (amount < 0 && !negative) return { ok: false, problem: "Pay cannot be below zero" };
  if (Math.abs(amount) > MOST_SGD) return { ok: false, problem: "That amount is too large" };
  // "-0" is no deduction.
  return { ok: true, amount: amount === 0 ? 0 : amount };
}

export interface PayBox {
  /** What is typed, or null while the box shows the stored amount. */
  text: string | null;
  status:
    | "idle"
    | "saving"
    /** Stored. `before` is the amount it replaced, which Undo puts back. */
    | "saved"
    | "undone"
    /** Not an amount: refused here, and the stored one is untouched. */
    | "invalid"
    /** Asked for and not stored. */
    | "failed"
    /** Not stored: somebody else changed the amount since it was shown. */
    | "conflict";
  /** What to say beside the box, on `invalid` and `failed`. */
  problem?: string;
  before?: number | null;
}

export const RESTING: PayBox = { text: null, status: "idle" };

export const typeInto = (text: string): PayBox => ({ text, status: "idle" });

/** What the box shows: the typing, else the stored amount. */
export function shownAmount(box: PayBox, stored: number | null): string {
  if (box.text !== null) return box.text;
  if (stored === null) return "";
  return stored.toFixed(2);
}

/**
 * What stands before the amount in its box. Pay is money going out, so it has a
 * minus like any other, and never reads as a sale. A deduction has a minus of
 * its own in the box, and brings money back, so it is only said to be pay.
 */
export const payPrefix = (shown: string): string => (shown.trim().startsWith("-") ? "Pay S$" : "−S$");

/**
 * The box is left, Enter is pressed (`again`), or Try again is: what it becomes,
 * and the amount to save when there is one. A box already saving starts no second
 * save, so two cannot land out of order. One that failed is tried again only when
 * asked, not each time focus passes through it.
 */
export function commit(
  box: PayBox,
  stored: number | null,
  { manual = false, again = false }: { manual?: boolean; again?: boolean } = {},
): { box: PayBox; save?: { amount: number | null } } {
  if (box.text === null || box.status === "saving") return { box };
  if (!again && (box.status === "failed" || box.status === "conflict")) return { box };
  const parsed = parseAmount(box.text, { negative: manual });
  if (!parsed.ok) return { box: { text: box.text, status: "invalid", problem: parsed.problem } };
  // A manual entry is its amount: without one there is nothing left of it.
  if (manual && parsed.amount === null) {
    return { box: { text: box.text, status: "invalid", problem: "Enter an amount, or delete the entry" } };
  }
  if (parsed.amount === stored) return { box: RESTING };
  return { box: { text: box.text, status: "saving" }, save: { amount: parsed.amount } };
}

/**
 * What to keep of a box taken away with its row, or null where nothing typed in
 * it is lost: it is at rest, holds the stored amount, is saving, or its failure
 * has been said.
 */
export function leftTyping(box: PayBox, stored: number | null, { manual = false }: { manual?: boolean } = {}): PayBox | null {
  if (box.status !== "idle" && box.status !== "invalid") return null;
  const { box: next, save } = commit(box, stored, { manual });
  if (next.text === null) return null;
  return save ? failed(next.text, "The list changed while you were typing.") : next;
}

export const saved = (before: number | null): PayBox => ({ text: null, status: "saved", before });
export const undone: PayBox = { text: null, status: "undone" };
export const failed = (text: string, problem: string): PayBox => ({ text, status: "failed", problem });
export const conflicted = (text: string): PayBox => ({ text, status: "conflict" });

/** Whether the box holds an amount that is not stored, and must say so. */
export const unsaved = (box: PayBox): boolean =>
  box.status === "invalid" || box.status === "failed" || box.status === "conflict";
