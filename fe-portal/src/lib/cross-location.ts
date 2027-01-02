/**
 * What saving the Cross-Location Add-On form sends, kept pure so its rules are
 * testable. The backend decides whether it is a new sale or a correction; the
 * form only has to know when to ask how it was paid.
 */

export type AddOnMethod = "card" | "paynow" | "cash" | "bank_transfer";

export const ADD_ON_METHODS: { value: AddOnMethod; label: string }[] = [
  { value: "card", label: "Card" },
  { value: "paynow", label: "PayNow" },
  { value: "cash", label: "Cash" },
  { value: "bank_transfer", label: "Bank transfer" },
];

export interface AddOnForm {
  /** What the plan carries today: null for none. */
  currentPaidSgd: string | null;
  amount: string;
  method: AddOnMethod | null;
  /** `customer` or a staff id; empty until staff pick one. */
  processedBy: string;
  reason: string;
}

export interface AddOnPayload {
  paid_sgd: number | null;
  method?: AddOnMethod;
  processed_by?: string;
  reason: string;
}

/** An Add-On already paid for is being corrected, so its sale keeps how it was paid and who processed it. */
export const isCorrection = (currentPaidSgd: string | null) => Number(currentPaidSgd ?? 0) > 0;

/** Money taken now, so staff have to say how, and who processed it. A blank or impossible amount is not one yet. */
export const isNewSale = (form: Pick<AddOnForm, "currentPaidSgd" | "amount">) =>
  !isCorrection(form.currentPaidSgd) && Number(form.amount) > 0;

/** What to send, or null while the form cannot be saved. */
export function addOnPayload(form: AddOnForm): AddOnPayload | null {
  const reason = form.reason.trim();
  const paid = Number(form.amount);
  // An empty field is not zero: recording a S$0 Add-On is a decision staff must
  // type, never one a blank box makes for them.
  if (!reason || form.amount.trim() === "" || !(paid >= 0)) return null;
  if (!isNewSale(form)) return { paid_sgd: paid, reason };
  if (!form.method || !form.processedBy) return null;
  return { paid_sgd: paid, method: form.method, processed_by: form.processedBy, reason };
}
