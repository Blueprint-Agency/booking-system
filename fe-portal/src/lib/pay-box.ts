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
  /** On `saved` and `undone`: the amount that is stored by it. */
  after?: number | null;
  /**
   * With `text`: the amount that was stored when the typing began, or that a
   * conflict has shown since. A save is asked for against this one and never
   * against whatever is stored by then, or the backend could not tell that
   * somebody else's amount is being written over.
   */
  seen?: number | null;
  /** The text came back with its row, and nobody has touched it since: only a button saves it. */
  kept?: true;
}

export const RESTING: PayBox = { text: null, status: "idle" };

const against = (seen: number | null | undefined): Pick<PayBox, "seen"> => (seen === undefined ? {} : { seen });
/** The stored amount the typing in a box is an answer to. */
export const seenBy = (box: PayBox, stored: number | null): number | null => (box.text === null || box.seen === undefined ? stored : box.seen);

/** `seen` is `seenBy` the box as it was: the first letter typed settles it. */
export const typeInto = (text: string, seen?: number | null): PayBox => ({ text, status: "idle", ...against(seen) });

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
 * asked, not each time focus passes through it. Kept text and a conflict are
 * saved only by their own button (`button`): the Enter that goes down the list
 * may be meant for no more than to pass them.
 */
export function commit(
  box: PayBox,
  stored: number | null,
  { manual = false, again = false, button = false }: { manual?: boolean; again?: boolean; button?: boolean } = {},
): { box: PayBox; save?: { amount: number | null } } {
  if (box.text === null || box.status === "saving") return { box };
  if (!button && (box.kept || box.status === "conflict")) return { box };
  if (!again && !button && box.status === "failed") return { box };
  const seen = against(box.seen);
  const parsed = parseAmount(box.text, { negative: manual });
  if (!parsed.ok) return { box: { text: box.text, status: "invalid", problem: parsed.problem, ...seen } };
  // A manual entry is its amount: without one there is nothing left of it.
  if (manual && parsed.amount === null) {
    return { box: { text: box.text, status: "invalid", problem: "Enter an amount, or delete the entry", ...seen } };
  }
  if (parsed.amount === stored) return { box: RESTING };
  return { box: { text: box.text, status: "saving", ...seen }, save: { amount: parsed.amount } };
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
  const left = save ? failed(next.text, "The list changed while you were typing.") : next;
  return { ...left, seen: seenBy(box, stored), kept: true };
}

/**
 * A box that was not saved, as its row comes back with `stored`: as it was left,
 * or a conflict where somebody has changed the amount since it was typed.
 */
export function broughtBack(box: PayBox, stored: number | null, { manual = false }: { manual?: boolean } = {}): PayBox {
  if (box.text === null || seenBy(box, stored) === stored) return box;
  const typed = parseAmount(box.text, { negative: manual });
  if (typed.ok && typed.amount === stored) return RESTING;
  return { ...conflicted(box.text, stored), kept: true };
}

export const saved = (before: number | null, after: number | null): PayBox => ({ text: null, status: "saved", before, after });

/**
 * Undo on a saved box: the amount before, in place of the one that save stored.
 * Another stored by now is somebody else's. On any other box there is nothing to
 * undo: pressed twice, the second comes before the button is gone.
 */
export function undo(box: PayBox, stored: number | null): { box: PayBox; save?: { amount: number | null } } {
  if (box.status !== "saved") return { box };
  const before = box.before ?? null;
  return {
    box: { text: shownAmount(RESTING, before), status: "saving", seen: box.after === undefined ? stored : box.after },
    save: { amount: before },
  };
}

/**
 * The box with `stored` in it: at rest once what it says is over. That is Saved
 * or Change undone beside another amount than it stored, and a conflict where
 * the other admin has since stored the very amount typed.
 */
export function asStored(box: PayBox, stored: number | null, { manual = false }: { manual?: boolean } = {}): PayBox {
  if (box.status === "saved" || box.status === "undone") return box.after === undefined || box.after === stored ? box : RESTING;
  if (box.status !== "conflict" || box.text === null) return box;
  const typed = parseAmount(box.text, { negative: manual });
  return typed.ok && typed.amount === stored ? RESTING : box;
}

export const undone: PayBox = { text: null, status: "undone" };
export const failed = (text: string, problem: string, seen?: number | null): PayBox => ({ text, status: "failed", problem, ...against(seen) });
/** `theirs` is the amount it says is stored now, which Save mine then replaces knowingly. */
export const conflicted = (text: string, theirs?: number | null): PayBox => ({ text, status: "conflict", ...against(theirs) });

/** Whether the box holds an amount that is not stored, and must say so. */
export const unsaved = (box: PayBox): boolean =>
  box.status === "invalid" || box.status === "failed" || box.status === "conflict";
