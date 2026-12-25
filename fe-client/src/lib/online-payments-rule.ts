/**
 * Whether a studio can take this payment online.
 *
 * Every studio takes card payments on its own payment account, and a studio
 * that has not supplied one takes none. The member is told so in words where a
 * buy button would otherwise be — a button that can only fail is worse than a
 * sentence.
 *
 * Pure, so it is testable without a browser.
 */
export const NO_ONLINE_PAYMENTS = "This studio isn't taking online payments yet.";

/** The ways a studio takes payment: a card on its Stripe account, and its own PayNow QR. */
export interface PaymentWays {
  card: boolean;
  paynow: boolean;
}

export type PaymentWay = "card" | "paynow";

/** The ways to put to the member: each one the studio takes, a card first. None until they are known. */
export const offeredWays = (ways: PaymentWays | null): PaymentWay[] =>
  (["card", "paynow"] as const).filter((way) => ways?.[way]);

/**
 * How this purchase will be paid: what the member picked, held to what the
 * studio takes. A card until they pick otherwise, and PayNow where it is the
 * only way. A part payment is by card only, so it overrides a PayNow pick.
 */
export function payingBy(ways: PaymentWays | null, picked: PaymentWay, partPayment = false): PaymentWay {
  if (!ways?.paynow || partPayment) return "card";
  return ways.card ? picked : "paynow";
}

/**
 * The checkout request's word for it. Nothing for a card, which is what a
 * request that does not say is: a backend from before the choice refuses the
 * field on a corporate package.
 */
export const paidBy = (way: PaymentWay): { payment_method?: PaymentWay } =>
  way === "paynow" ? { payment_method: way } : {};

/** A PayNow checkout's own page, where the member pays and says so. */
export const paynowHref = (id: string): string => `/checkout/paynow/${id}`;

/**
 * Where a started checkout sends the member next, off the server's answer:
 * the studio's PayNow page in this app, or Stripe's own. Null when it is neither.
 */
export function nextPaymentStep(
  data: { url?: string | null; outcome?: string; paynow_payment_id?: string } | null,
): { way: PaymentWay; href: string } | null {
  if (data?.outcome === "paynow" && data.paynow_payment_id) {
    return { way: "paynow", href: paynowHref(data.paynow_payment_id) };
  }
  return data?.url ? { way: "card", href: data.url } : null;
}

/**
 * Is this purchase blocked because the studio takes no online payments?
 *
 * Only when the studio has *said* it takes none (`false`) and there is money to
 * take. Unknown (`null` — still loading, or the read failed) never blocks: the
 * server refuses the checkout anyway, and a studio that does sell must not lose
 * its buy button to a slow request. A $0 purchase never reaches the payment
 * provider, so it is never blocked. A price that is not a number reads as paid,
 * as it does on the buy button — bad catalogue data must never look free.
 */
export function blockedByPayments(onlinePayments: boolean | null, amountSgd: string | number): boolean {
  return onlinePayments === false && !(Number(amountSgd) <= 0);
}
